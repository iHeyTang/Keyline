import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  DESKTOP_PET_DEFAULT_SIZE,
  DESKTOP_PET_MAX_SIZE,
  DESKTOP_PET_MIN_SIZE,
  DESKTOP_PET_SIZE_PRESETS,
  buildApprovalNotificationPayload,
  buildApprovalNotificationTarget,
  buildMatterTransitionNotification,
  clampDesktopPetSize,
  dismissPetBubble,
  dismissPetBubblesMatching,
  enqueuePetBubble,
  extractBubbleApprovalId,
  extractBubbleTaskId,
  pruneResolvedApprovalBubbles,
  reconcilePetBubbleQueue,
  resolveApprovalDisplayOptions,
  resolveDesktopPetCompactSize,
  resolvePetBubbleActionHint,
  resolvePetBubbleAutoDismissMs,
  resolvePetBubbleBackgroundAutoDismissMs,
  resolvePetBubbleWindowSize,
  resolvePetExpandedWindowSize,
} from "./desktop-pet-bubble.ts";

function makeBubble(overrides = {}) {
  return {
    id: "n-1",
    title: "任务已完成",
    body: "内容已交付",
    tone: "ready",
    kind: "task_done",
    createdAt: 1000,
    ...overrides,
  };
}

test("enqueuePetBubble prioritizes sticky approvals ahead of routine notices and deduplicates by id", () => {
  let queue = [];
  queue = enqueuePetBubble(queue, makeBubble({ id: "done-1", kind: "task_done" }));
  queue = enqueuePetBubble(queue, makeBubble({ id: "chat-1", kind: "chat" }));
  assert.deepEqual(queue.map((b) => b.id), ["chat-1", "done-1"]);

  // Sticky approval jumps immediately to front
  queue = enqueuePetBubble(queue, makeBubble({
    id: "live-approval:ap-1",
    kind: "approval",
    tone: "warn",
    approvalId: "ap-1",
  }));
  assert.deepEqual(queue.map((b) => b.id), ["live-approval:ap-1", "chat-1", "done-1"]);

  // Routine notice arriving while an approval is active stays queued behind the approval
  queue = enqueuePetBubble(queue, makeBubble({ id: "done-2", kind: "task_done" }));
  assert.deepEqual(queue.map((b) => b.id), ["live-approval:ap-1", "done-2", "chat-1", "done-1"]);

  // Duplicate id replaces without duplicating
  queue = enqueuePetBubble(queue, makeBubble({ id: "done-2", kind: "task_done", title: "更新后" }));
  assert.equal(queue.filter((b) => b.id === "done-2").length, 1);
  assert.equal(queue[1]?.title, "更新后");

  // Dismiss advances cleanly
  queue = dismissPetBubble(queue, "live-approval:ap-1");
  assert.equal(queue[0]?.id, "done-2");
});

test("resolvePetBubbleAutoDismissMs keeps approvals/decisions sticky and auto-dismisses routine notices", () => {
  assert.equal(resolvePetBubbleAutoDismissMs({ kind: "approval" }), null);
  assert.equal(resolvePetBubbleAutoDismissMs({ kind: "decision" }), null);
  assert.ok((resolvePetBubbleAutoDismissMs({ kind: "task_done" }) ?? 0) >= 5000);
  assert.ok((resolvePetBubbleAutoDismissMs({ kind: "task_failed" }) ?? 0) >= 7000);
  assert.ok((resolvePetBubbleAutoDismissMs({ kind: "test" }) ?? 0) >= 4000);
  assert.equal(resolvePetBubbleActionHint({ kind: "task_done" }), "查看交付 →");
  assert.equal(resolvePetBubbleActionHint({ kind: "task_failed" }), "查看原因 →");
});

test("pruneResolvedApprovalBubbles waits for hydration before evicting resolved approvals", () => {
  const queue = [
    makeBubble({ id: "live-approval:ap-new", kind: "approval", approvalId: "ap-new" }),
    makeBubble({ id: "live-approval:ap-done", kind: "approval", approvalId: "ap-done" }),
    makeBubble({ id: "done-1", kind: "task_done" }),
  ];

  // ap-new has not yet been seen in bundle (still loading) -> must stay!
  // ap-done was previously seen and is now gone from liveApprovalIds -> must prune!
  const pruned = pruneResolvedApprovalBubbles(
    queue,
    new Set(["ap-other"]),
    new Set(["ap-done"]),
  );
  assert.deepEqual(pruned.map((b) => b.id), ["live-approval:ap-new", "done-1"]);
});

test("resolveApprovalDisplayOptions enriches external_send approvals with approve_and_auto_send", () => {
  const opts = resolveApprovalDisplayOptions({
    id: "ap-ext",
    agentId: "ag-1",
    title: "发送外部消息",
    summary: "向群聊回复",
    status: "pending",
    actionKind: "external_send",
    detail: { endpointId: "ep-1", externalChatId: "oc_123" },
    options: [
      { id: "approve", label: "批准发送", tone: "primary" },
      { id: "reject", label: "拒绝", tone: "destructive" },
    ],
    createdAt: 1,
    updatedAt: 1,
  });
  assert.deepEqual(opts.map((o) => o.id), ["approve", "approve_and_auto_send", "reject"]);
});

test("resolveApprovalDisplayOptions suppresses 1-click actions for secret_input approvals", () => {
  const opts = resolveApprovalDisplayOptions({
    id: "ap-secret",
    agentId: "ag-1",
    title: "配置统计令牌",
    summary: "机密盲填",
    status: "pending",
    actionKind: "secret_input",
    detail: { desktopOnly: true },
    options: [
      { id: "secret_saved", label: "安全保存", tone: "primary" },
      { id: "cancel", label: "暂不配置", tone: "destructive" },
    ],
    createdAt: 1,
    updatedAt: 1,
  });
  assert.deepEqual(opts, []);
});

test("resolvePetBubbleWindowSize reserves room for stacked peeking layers and fanned-out deck", () => {
  const single = resolvePetBubbleWindowSize({ queueLength: 1, hasInlineActions: false, fanned: false });
  const twoStacked = resolvePetBubbleWindowSize({ queueLength: 2, hasInlineActions: false, fanned: false });
  const threeStacked = resolvePetBubbleWindowSize({ queueLength: 4, hasInlineActions: false, fanned: false });
  const fannedTwo = resolvePetBubbleWindowSize({ queueLength: 2, hasInlineActions: false, fanned: true });
  const fannedFour = resolvePetBubbleWindowSize({ queueLength: 4, hasInlineActions: false, fanned: true });

  assert.ok(twoStacked.height > single.height);
  assert.ok(threeStacked.height > twoStacked.height);
  assert.ok(fannedTwo.height > threeStacked.height);
  assert.ok(fannedFour.height >= fannedTwo.height);
  assert.ok(
    resolvePetBubbleWindowSize({ queueLength: 3, hasInlineActions: true, fanned: false }).height
      > threeStacked.height,
  );
});

test("desktop pet size helpers clamp safely and preserve popover room across all pet sizes", () => {
  assert.equal(clampDesktopPetSize(undefined), DESKTOP_PET_DEFAULT_SIZE);
  assert.equal(clampDesktopPetSize(null), DESKTOP_PET_DEFAULT_SIZE);
  assert.equal(clampDesktopPetSize(0), DESKTOP_PET_DEFAULT_SIZE);
  assert.equal(clampDesktopPetSize(Number.NaN), DESKTOP_PET_DEFAULT_SIZE);
  assert.equal(clampDesktopPetSize(24), DESKTOP_PET_MIN_SIZE);
  assert.equal(clampDesktopPetSize(92), 92);
  assert.equal(clampDesktopPetSize(320), DESKTOP_PET_MAX_SIZE);
  assert.equal(DESKTOP_PET_SIZE_PRESETS.length, 4);

  // Must match Rust desktop_pet_compact_size identically
  assert.deepEqual(resolveDesktopPetCompactSize(64), { width: 132, height: 114, anchorWidth: 100, petSize: 64 });
  assert.deepEqual(resolveDesktopPetCompactSize(92), { width: 132, height: 142, anchorWidth: 100, petSize: 92 });
  assert.deepEqual(resolveDesktopPetCompactSize(118), { width: 158, height: 168, anchorWidth: 126, petSize: 118 });
  assert.deepEqual(resolveDesktopPetCompactSize(144), { width: 184, height: 194, anchorWidth: 152, petSize: 144 });
  assert.deepEqual(resolveDesktopPetCompactSize(156), { width: 196, height: 206, anchorWidth: 164, petSize: 156 });

  const smallBubble = resolvePetBubbleWindowSize({ queueLength: 1, hasInlineActions: false, fanned: false, petSize: 72 });
  const defaultBubble = resolvePetBubbleWindowSize({ queueLength: 1, hasInlineActions: false, fanned: false, petSize: 92 });
  const largeBubble = resolvePetBubbleWindowSize({ queueLength: 1, hasInlineActions: false, fanned: false, petSize: 144 });
  assert.equal(defaultBubble.height - smallBubble.height, 20);
  assert.equal(largeBubble.height - defaultBubble.height, 52);

  const defaultExpanded = resolvePetExpandedWindowSize(92);
  const largeExpanded = resolvePetExpandedWindowSize(144);
  assert.deepEqual(defaultExpanded, { width: 396, height: 488 });
  assert.equal(largeExpanded.height - defaultExpanded.height, 52);
});

test("DesktopPetWindow uses unified popover slot, stacked bubble deck, dynamic pet size vars, and unclipped shadow padding", () => {
  const source = readFileSync(join(import.meta.dirname, "DesktopPetWindow.tsx"), "utf8");
  assert.match(source, /listen<DesktopPetNotificationPayload>\("desktop-pet-notify"/);
  assert.match(source, /showOnStartup:\s*true/);
  assert.match(source, /className="dp-popover-slot"/);
  assert.match(source, /className="dp-bubble-stack"/);
  assert.match(source, /dp-bubble-card-behind/);
  assert.match(source, /收起堆叠/);
  assert.match(source, /全部清除/);
  assert.match(source, /--dp-pet-size/);
  assert.match(source, /--dp-pet-anchor-w/);
  assert.match(source, /--dp-pet-compact-w/);
  assert.match(source, /--dp-pet-offset-x/);
  assert.match(source, /dryRun:\s*true/);
  assert.match(source, /mode:\s*petWindowMode/);

  const css = readFileSync(join(import.meta.dirname, "desktop-pet.css"), "utf8");
  assert.match(css, /\.dp-popover-slot\s*\{/);
  assert.match(css, /\.dp-bubble-stack\[data-fanned="false"\]\s+\.dp-bubble-stack-deck\s*\{[^}]*display:\s*grid;/);
  assert.match(css, /\.dp-bubble-card-behind\[data-stack-index="1"\]/);
  assert.match(css, /\.dp-bubble-card-behind\[data-stack-index="2"\]/);
  assert.match(css, /:root\[data-window="desktop-pet"\]\s+\.pp-mofli-avatar\[data-size="pet"\]\s*\{[^}]*width:\s*var\(--dp-pet-size,\s*92px\);/);
  assert.match(css, /\.dp-pet-anchor\s*\{[^}]*width:\s*var\(--dp-pet-anchor-w,\s*100px\);[^}]*margin-left:\s*clamp\(0px,\s*var\(--dp-pet-offset-x,\s*0px\),\s*calc\(100vw - var\(--dp-pet-compact-w,\s*132px\)\)\);/);
  assert.match(css, /\.dp-root\s*\{[^}]*padding:\s*12px 16px 14px;/);
  assert.match(css, /\.dp-bubble-card\s*\{/);
  assert.match(css, /\.dp-bubble-timer-bar\s*\{/);

  const settingsSource = readFileSync(join(import.meta.dirname, "../settings/DesktopPetSettings.tsx"), "utf8");
  assert.match(settingsSource, /showOnStartup:\s*true/);
  assert.match(settingsSource, /id="desktop-pet-size"/);
  assert.match(settingsSource, /DESKTOP_PET_SIZE_PRESETS/);
  assert.match(settingsSource, /size:\s*normalized\.size/);

  const notifyPrefsSource = readFileSync(join(import.meta.dirname, "../settings/NotificationsPreferences.tsx"), "utf8");
  assert.match(notifyPrefsSource, /showOnStartup:\s*true/);
  assert.match(notifyPrefsSource, /size:\s*clampDesktopPetSize\(nextSettings\.size\)/);
});

function makeMatter(id, overrides = {}) {
  const { task: taskOverrides, ...rest } = overrides;
  return {
    task: {
      id,
      title: `任务 ${id}`,
      status: "completed",
      channelId: "channel:general",
      createdAt: 1000,
      updatedAt: 2000,
      finishedAt: 2000,
      ...taskOverrides,
    },
    ownerAgentId: "agent:general",
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
    lastDeliveredAt: 2000,
    progressDone: 1,
    progressTotal: 1,
    bossSummary: "交付摘要",
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
    ...rest,
  };
}

function makeApproval(id, overrides = {}) {
  return {
    id,
    channelId: "channel:general",
    agentId: "agent:general",
    actionKind: "destructive_command",
    title: "允许执行命令",
    summary: "运行构建脚本",
    detail: {},
    status: "pending",
    createdAt: 1500,
    ...overrides,
  };
}

test("buildMatterTransitionNotification suppresses duplicate matter-boss on live approvals, classifies failures accurately, and versions follow-up completions", () => {
  // 1) Approval-driven needs_boss must NOT emit a duplicate button-less matter-boss notification
  const awaitingApprovalMatter = makeMatter("m-ap", {
    matterPhase: "needs_boss",
    pendingDecisionCount: 1,
    task: { status: "running", updatedAt: 3000 },
  });
  assert.equal(
    buildMatterTransitionNotification({ phase: "running", status: "running" }, awaitingApprovalMatter),
    null,
  );

  // 2) Failed matter (whose matterPhase resolves to needs_boss) must emit matter-failed, NOT matter-boss
  const failedMatter = makeMatter("m-fail", {
    matterPhase: "needs_boss",
    pendingDecisionCount: 0,
    lastDeliveredAt: 4000,
    task: { status: "failed", error: "构建超时", updatedAt: 4000 },
  });
  const failedNote = buildMatterTransitionNotification({ phase: "running", status: "running" }, failedMatter);
  assert.ok(failedNote);
  assert.equal(failedNote.id, "matter-failed:m-fail:4000");
  assert.equal(failedNote.title, "任务执行失败");
  assert.deepEqual(failedNote.target, { taskId: "m-fail" });

  // 3) Genuine non-approval needs_boss emits decision targeting the task directly
  const blockedMatter = makeMatter("m-boss", {
    matterPhase: "needs_boss",
    pendingDecisionCount: 0,
    lastDeliveredAt: 5000,
    task: { status: "completed", updatedAt: 5000 },
  });
  const bossNote = buildMatterTransitionNotification({ phase: "running", status: "running" }, blockedMatter);
  assert.ok(bossNote);
  assert.equal(bossNote.id, "matter-boss:m-boss:5000");
  assert.deepEqual(bossNote.target, { taskId: "m-boss" });

  // 4) Follow-up completion generates a fresh id based on lastDeliveredAt so Rust dedup does not drop it
  const doneTurn1 = makeMatter("m-follow", { matterPhase: "completed", lastDeliveredAt: 6000 });
  const doneTurn2 = makeMatter("m-follow", { matterPhase: "completed", lastDeliveredAt: 9000 });
  const n1 = buildMatterTransitionNotification({ phase: "running", status: "running" }, doneTurn1);
  const n2 = buildMatterTransitionNotification({ phase: "running", status: "running" }, doneTurn2);
  assert.equal(n1?.id, "matter-done:m-follow:6000");
  assert.equal(n2?.id, "matter-done:m-follow:9000");
  assert.notEqual(n1?.id, n2?.id);
});

test("buildApprovalNotificationPayload routes directly to task, chat, or browser tab with contextual titles", () => {
  const taskEscalation = makeApproval("ap-1", {
    actionKind: "owner_escalation",
    rootTaskId: "task-9",
    title: "确认发布范围",
  });
  const p1 = buildApprovalNotificationPayload(taskEscalation, { agentName: "小助手", matterTitle: "发版准备" });
  assert.equal(p1.id, "live-approval:ap-1");
  assert.equal(p1.title, "需要你拍板");
  assert.deepEqual(p1.target, { taskId: "task-9", approvalId: "ap-1" });

  const chatApproval = makeApproval("ap-2", {
    actionKind: "secret_input",
    channelId: "channel:sec:abc",
    title: "填写 API Token",
  });
  const p2 = buildApprovalNotificationPayload(chatApproval);
  assert.equal(p2.title, "需要安全录入");
  assert.deepEqual(p2.target, {
    section: "chat",
    channelId: "channel:sec:abc",
    agentId: "agent:general",
    approvalId: "ap-2",
  });

  const browserApproval = makeApproval("ap-3", {
    actionKind: "browser_takeover",
    rootTaskId: "task-12",
    detail: { tabId: "tab-42" },
    title: "网页需要你接管：登录",
  });
  const p3 = buildApprovalNotificationPayload(browserApproval);
  assert.equal(p3.title, "需要你接管网页");
  assert.deepEqual(buildApprovalNotificationTarget(browserApproval), {
    section: "browser",
    browserTabId: "tab-42",
    taskId: "task-12",
    channelId: "channel:general",
    agentId: "agent:general",
    approvalId: "ap-3",
  });

  const sideChatApproval = makeApproval("ap-side", {
    actionKind: "destructive_command",
    channelId: "sidechat:deadbeef0001",
    detail: { sideChatParentTaskId: "task-88", sideChatChannelTitle: "核对账单" },
    title: "允许后台执行高风险命令：Inspect schema",
  });
  const pSide = buildApprovalNotificationPayload(sideChatApproval, {
    agentName: "Hey 研发",
    matterTitle: "去掉7天免费额度",
  });
  assert.match(pSide.subtitle, /侧边对话 · 去掉7天免费额度/);
  assert.deepEqual(pSide.target, {
    taskId: "task-88",
    sideChatChannelId: "sidechat:deadbeef0001",
    approvalId: "ap-side",
  });
});

test("enqueuePetBubble deduplicates same-task decision vs approval bubbles while preserving multiple distinct approvals", () => {
  let queue = [];
  // Generic decision arrives first
  queue = enqueuePetBubble(queue, makeBubble({
    id: "matter-boss:m1:1000",
    kind: "decision",
    tone: "warn",
    target: { taskId: "m1" },
  }));
  assert.equal(extractBubbleTaskId(queue[0]), "m1");

  // Live approval for same task supersedes the generic decision bubble
  queue = enqueuePetBubble(queue, makeBubble({
    id: "live-approval:ap-1",
    kind: "approval",
    tone: "warn",
    approvalId: "ap-1",
    target: { taskId: "m1", approvalId: "ap-1" },
  }));
  assert.deepEqual(queue.map((b) => b.id), ["live-approval:ap-1"]);
  assert.equal(extractBubbleApprovalId(queue[0]), "ap-1");

  // Subsequent generic decision for same task is suppressed while approval is queued
  queue = enqueuePetBubble(queue, makeBubble({
    id: "matter-boss:m1:2000",
    kind: "decision",
    tone: "warn",
    target: { taskId: "m1" },
  }));
  assert.deepEqual(queue.map((b) => b.id), ["live-approval:ap-1"]);

  // A second distinct approval on the same task stays queued alongside the first
  queue = enqueuePetBubble(queue, makeBubble({
    id: "live-approval:ap-2",
    kind: "approval",
    tone: "warn",
    approvalId: "ap-2",
    target: { taskId: "m1", approvalId: "ap-2" },
  }));
  assert.deepEqual(queue.map((b) => b.id), ["live-approval:ap-2", "live-approval:ap-1"]);

  // Newer task_done replaces older task_failed for the same task
  queue = enqueuePetBubble(queue, makeBubble({
    id: "matter-failed:m2:1000",
    kind: "task_failed",
    tone: "error",
    target: { taskId: "m2" },
  }));
  queue = enqueuePetBubble(queue, makeBubble({
    id: "matter-done:m2:2000",
    kind: "task_done",
    tone: "ready",
    target: { taskId: "m2" },
  }));
  assert.deepEqual(queue.map((b) => b.id), ["live-approval:ap-2", "live-approval:ap-1", "matter-done:m2:2000"]);
});

test("dismissPetBubblesMatching removes viewed tasks, channels, approvals, and browser tabs cleanly", () => {
  const initial = [
    makeBubble({ id: "live-approval:ap-1", kind: "approval", approvalId: "ap-1", target: { taskId: "m1", approvalId: "ap-1" } }),
    makeBubble({ id: "matter-done:m2:2000", kind: "task_done", target: { taskId: "m2", channelId: "channel:general" } }),
    makeBubble({ id: "chat-reply:r1", kind: "chat", target: { section: "chat", channelId: "channel:general" } }),
    makeBubble({ id: "live-approval:ap-browser", kind: "approval", approvalId: "ap-browser", target: { section: "browser", browserTabId: "tab-9", approvalId: "ap-browser" } }),
  ];

  // Viewing channel:general clears chat-reply:r1 but does NOT clear unrelated task m2 sharing channel:general
  const afterChat = dismissPetBubblesMatching(initial, { channelId: "channel:general" });
  assert.deepEqual(afterChat.map((b) => b.id), ["live-approval:ap-1", "matter-done:m2:2000", "live-approval:ap-browser"]);

  // Viewing task m1 clears its approval bubble
  const afterTask1 = dismissPetBubblesMatching(afterChat, { taskId: "m1" });
  assert.deepEqual(afterTask1.map((b) => b.id), ["matter-done:m2:2000", "live-approval:ap-browser"]);

  // Opening browser tab-9 clears its takeover bubble
  const afterBrowser = dismissPetBubblesMatching(afterTask1, { browserTabId: "tab-9" });
  assert.deepEqual(afterBrowser.map((b) => b.id), ["matter-done:m2:2000"]);

  // No-op criteria preserves array identity
  const unchanged = dismissPetBubblesMatching(afterBrowser, { taskId: "non-existent" });
  assert.strictEqual(unchanged, afterBrowser);
});

test("reconcilePetBubbleQueue evicts viewed/closed/resumed matters and race-resolved approvals without premature pruning", () => {
  const mViewed = makeMatter("m-viewed", { lastDeliveredAt: 2000, lastViewedAt: 2500 });
  const mUnseen = makeMatter("m-unseen", { lastDeliveredAt: 3000, lastViewedAt: 1000 });
  const mClosed = makeMatter("m-closed", { disposition: "closed", matterPhase: "completed" });
  const mResumed = makeMatter("m-resumed", { disposition: "in_progress", matterPhase: "running", task: { status: "running", updatedAt: 4000 } });
  const mBossViewed = makeMatter("m-boss-viewed", { matterPhase: "needs_boss", pendingDecisionCount: 0, lastDeliveredAt: 2000, lastViewedAt: 2600 });

  const mattersById = new Map([mViewed, mUnseen, mClosed, mResumed, mBossViewed].map((m) => [m.task.id, m]));
  const liveAp = makeApproval("ap-live", { rootTaskId: "m-unseen" });

  const queue = [
    makeBubble({ id: "live-approval:ap-live", kind: "approval", approvalId: "ap-live", target: { taskId: "m-unseen", approvalId: "ap-live" }, createdAt: 2100 }),
    makeBubble({ id: "live-approval:ap-race-gone", kind: "approval", approvalId: "ap-race-gone", createdAt: 2100 }),
    makeBubble({ id: "matter-boss:m-boss-viewed:2000", kind: "decision", target: { taskId: "m-boss-viewed" }, createdAt: 2100 }),
    makeBubble({ id: "matter-done:m-viewed:2000", kind: "task_done", target: { taskId: "m-viewed" }, createdAt: 2100 }),
    makeBubble({ id: "matter-done:m-unseen:3000", kind: "task_done", target: { taskId: "m-unseen" }, createdAt: 3100 }),
    makeBubble({ id: "matter-done:m-closed:2000", kind: "task_done", target: { taskId: "m-closed" }, createdAt: 2100 }),
    makeBubble({ id: "matter-failed:m-resumed:2000", kind: "task_failed", target: { taskId: "m-resumed" }, createdAt: 2100 }),
  ];

  // Before post-arrival bundle completes (bundleCompleteSeq=1 < minFreshSeq=2):
  // - ap-race-gone (never seen in seenLiveApprovalIds) must NOT be pruned yet
  // - m-viewed & m-boss-viewed already have lastViewedAt (2500/2600) >= createdAt (2100), so they ARE pruned immediately
  // - m-resumed has updatedAt (4000) >= createdAt (2100), so it IS pruned immediately
  const freshSeq = new Map(queue.map((b) => [b.id, 2]));
  const beforeFresh = reconcilePetBubbleQueue({
    queue,
    mattersById,
    liveApprovals: [liveAp],
    seenLiveApprovalIds: new Set(["ap-live"]),
    bundleCompleteSeq: 1,
    bubbleFreshSeqById: freshSeq,
  });
  assert.deepEqual(
    beforeFresh.map((b) => b.id),
    ["live-approval:ap-live", "live-approval:ap-race-gone", "matter-done:m-unseen:3000", "matter-done:m-closed:2000"],
  );

  // Once post-arrival bundle completes (bundleCompleteSeq=2 >= minFreshSeq=2):
  // - ap-race-gone (still absent from liveApprovals) IS evicted!
  // - m-closed IS evicted!
  // - ap-live and m-unseen STAY!
  const afterFresh = reconcilePetBubbleQueue({
    queue: beforeFresh,
    mattersById,
    liveApprovals: [liveAp],
    seenLiveApprovalIds: new Set(["ap-live"]),
    bundleCompleteSeq: 2,
    bubbleFreshSeqById: freshSeq,
  });
  assert.deepEqual(
    afterFresh.map((b) => b.id),
    ["live-approval:ap-live", "matter-done:m-unseen:3000"],
  );

  // Stable pass returns exact same array reference
  const stable = reconcilePetBubbleQueue({
    queue: afterFresh,
    mattersById,
    liveApprovals: [liveAp],
    seenLiveApprovalIds: new Set(["ap-live"]),
    bundleCompleteSeq: 3,
    bubbleFreshSeqById: freshSeq,
  });
  assert.strictEqual(stable, afterFresh);
});

test("compact approvals open the workspace to review the full browser form summary", () => {
  const form = makeApproval("ap-form", {
    actionKind: "external_send",
    rootTaskId: "task-form",
    detail: { requestType: "browser_form_submit" },
    options: [
      { id: "accept", label: "批准并提交", tone: "primary" },
      { id: "decline", label: "取消提交", tone: "destructive" },
    ],
  });
  assert.deepEqual(resolveApprovalDisplayOptions(form), []);
  assert.equal(buildApprovalNotificationTarget(form).taskId, "task-form");
  assert.equal(buildApprovalNotificationTarget(form).approvalId, "ap-form");
  assert.deepEqual(resolveApprovalDisplayOptions({ ...form, detail: {} }).map((option) => option.id), ["accept", "decline"]);

  const upload = makeApproval("ap-upload", {
    actionKind: "external_send",
    rootTaskId: "task-upload",
    detail: {
      requestType: "browser_file_upload",
      destinationOrigin: "https://upload.example",
      filePaths: ["/tmp/a/report.png", "/tmp/b/report.png"],
    },
    options: [
      { id: "accept", label: "批准并上传", tone: "primary" },
      { id: "reject", label: "取消上传", tone: "destructive" },
    ],
  });
  assert.deepEqual(resolveApprovalDisplayOptions(upload), []);
  assert.equal(buildApprovalNotificationTarget(upload).taskId, "task-upload");
  assert.equal(buildApprovalNotificationTarget(upload).approvalId, "ap-upload");
});

test("compact approvals require details for marked runtime review escalations only", () => {
  const regular = makeApproval("ap-regular", {
    actionKind: "destructive_command",
    detail: { source: "runtime_permission" },
    options: [
      { id: "accept", label: "批准本次", tone: "primary" },
      { id: "decline", label: "拒绝", tone: "destructive" },
    ],
  });
  assert.deepEqual(resolveApprovalDisplayOptions(regular).map((option) => option.id), ["accept", "decline"]);
  assert.deepEqual(resolveApprovalDisplayOptions({
    ...regular,
    detail: { ...regular.detail, aiAutoReview: { decision: "ask", riskLevel: "medium" } },
  }), []);
  assert.deepEqual(resolveApprovalDisplayOptions({
    ...regular,
    detail: { ...regular.detail, upstreamAutoReviewed: true },
  }), []);
});

test("resolveApprovalDisplayOptions preserves reject button on 4-option approvals and promotes recommended choice", () => {
  const fourOpts = resolveApprovalDisplayOptions(makeApproval("ap-4", {
    options: [
      { id: "accept", label: "允许本次", tone: "primary" },
      { id: "accept_session", label: "本会话同类放行", tone: "default" },
      { id: "accept_always", label: "始终允许 npm", tone: "default" },
      { id: "decline", label: "拒绝", tone: "destructive" },
    ],
  }));
  assert.deepEqual(fourOpts.map((o) => o.id), ["accept", "accept_session", "decline"]);

  const recommendedOpts = resolveApprovalDisplayOptions(makeApproval("ap-rec", {
    actionKind: "owner_escalation",
    options: [
      { id: "opt_a", label: "方案 A", tone: "default" },
      { id: "opt_b", label: "方案 B", tone: "default", recommended: true },
      { id: "opt_c", label: "方案 C", tone: "default" },
      { id: "cancel", label: "暂不推进", tone: "destructive" },
    ],
  }));
  assert.deepEqual(recommendedOpts.map((o) => o.id), ["opt_b", "opt_a", "cancel"]);
  assert.equal(recommendedOpts[0]?.tone, "primary");

  assert.equal(resolvePetBubbleBackgroundAutoDismissMs({ kind: "approval" }), null);
  assert.equal(resolvePetBubbleBackgroundAutoDismissMs({ kind: "decision" }), null);
  assert.ok((resolvePetBubbleBackgroundAutoDismissMs({ kind: "task_done" }) ?? 0) >= 14000);
});

test("DesktopPetWindow, AgentWorkspaceWindow, and MatterXrayView wire viewed dismissal and quick actions cleanly", () => {
  const petSrc = readFileSync(join(import.meta.dirname, "DesktopPetWindow.tsx"), "utf8");
  assert.match(petSrc, /listen<DesktopPetDismissCriteria>\("desktop-pet-dismiss"/);
  assert.match(petSrc, /reconcilePetBubbleQueue\(/);
  assert.match(petSrc, /buildApprovalNotificationPayload\(/);
  assert.match(petSrc, /buildMatterTransitionNotification\(/);
  assert.match(petSrc, /isRejectApprovalOption\(/);
  assert.match(petSrc, /前往安全录入/);
  assert.match(petSrc, /接管网页/);
  assert.match(petSrc, /document\.addEventListener\("mouseleave"/);
  assert.match(petSrc, /window\.addEventListener\("blur"/);

  const wsSrc = readFileSync(join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");
  assert.match(wsSrc, /desktop_pet_dismiss_bubbles/);
  assert.match(wsSrc, /buildApprovalNotificationPayload\(/);
  assert.match(wsSrc, /buildMatterTransitionNotification\(/);

  const xraySrc = readFileSync(join(import.meta.dirname, "MatterXrayView.tsx"), "utf8");
  assert.match(xraySrc, /!windowFocused/);
});
