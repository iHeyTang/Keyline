import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readDeskCss } from "../panels/read-desk-css.mjs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  RESUME_INTERRUPTED_ACTION_ID,
  canMarkMatterComplete,
  computeProjectNavActivityMap,
  computeTasksNavBadgeSummary,
  formatProjectNavStatusSummary,
  formatWaitingSummary,
  isMatterUnseen,
  isMatterViewedPending,
  partitionMyTurnMatters,
  partitionTaskRailMatters,
  resolveHandoffCardPresentation,
  resolveMatterDisposition,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
  resolveMatterStatusIconKind,
} from "./matter-disposition.ts";

function makeMatter(id, overrides = {}) {
  return {
    task: {
      id,
      title: `任务 ${id}`,
      text: "body",
      status: "completed",
      createdAt: 1000,
      updatedAt: 2000,
      finishedAt: 2000,
      ...(overrides.task ?? {}),
    },
    ownerAgentId: "agent:coder",
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
    lastDeliveredAt: 2000,
    progressDone: 1,
    progressTotal: 1,
    bossSummary: "已完成",
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
    ...overrides,
  };
}

test("partitions unseen vs viewedPending cleanly and includes both in tasks nav badge", () => {
  const unseen = makeMatter("m1", { lastDeliveredAt: 5000 });
  const viewedPending = makeMatter("m2", { lastDeliveredAt: 4000, lastViewedAt: 4500 });
  const running = makeMatter("m3", { matterPhase: "running", disposition: "in_progress" });
  const waiting = makeMatter("m4", { disposition: "waiting" });
  const closed = makeMatter("m5", { disposition: "closed", closedAt: 6000 });

  assert.equal(isMatterUnseen(unseen), true);
  assert.equal(isMatterViewedPending(unseen), false);
  assert.equal(isMatterUnseen(viewedPending), false);
  assert.equal(isMatterViewedPending(viewedPending), true);
  assert.equal(resolveMatterDisposition(running), "in_progress");
  assert.equal(resolveMatterDisposition(waiting), "waiting");
  assert.equal(resolveMatterDisposition(closed), "closed");

  const { unseen: u, viewedPending: v } = partitionMyTurnMatters([unseen, viewedPending, running, waiting, closed]);
  assert.deepEqual(u.map((m) => m.task.id), ["m1"]);
  assert.deepEqual(v.map((m) => m.task.id), ["m2"]);

  const badge = computeTasksNavBadgeSummary([unseen, viewedPending, running, waiting, closed], [
    {
      id: "inbox:decision:ext-1",
      kind: "decision",
      title: "飞书外发审批",
      summary: "待确认",
      status: "pending",
      channelId: "ch:ext",
      createdAt: 5000,
      updatedAt: 5000,
    },
  ]);
  assert.equal(badge.total, 3); // m1 + m2 + ext-1
  assert.equal(badge.unseenCount, 2); // m1 + ext-1
  assert.equal(badge.viewedPendingCount, 1); // m2
  assert.equal(badge.hasUrgent, true);
});

test("formatWaitingSummary formats dependency auto-resume, snooze time, and note", () => {
  const dep = makeMatter("dep-1", { task: { title: "接口文档" } });
  const map = new Map([["dep-1", dep]]);
  const now = new Date(2026, 11, 12, 14, 0, 0).getTime();
  const wakeAt = new Date(2026, 11, 12, 18, 0, 0).getTime();

  const text = formatWaitingSummary({
    waitForMatterIds: ["dep-1"],
    onWakeAction: "auto_resume",
    wakeAt,
    reason: "等接口确认",
    setAt: now,
  }, map, now);

  assert.match(text, /等 「接口文档」 完成后自动续跑/);
  assert.match(text, /今天 18:00 自动续跑/);
  assert.match(text, /等接口确认/);
});

test("resolveHandoffCardPresentation synthesizes resume action and non-duplicate copy for interrupted matters", () => {
  const legacyInterrupted = makeMatter("int-1", {
    matterPhase: "interrupted",
    disposition: "needs_action",
    bossSummary: "应用关闭或重启，本次运行被中断。已有进展已保留。",
    handoffBrief: undefined,
  });
  const card = resolveHandoffCardPresentation(legacyInterrupted);
  assert.equal(card.variant, "interrupted");
  assert.equal(card.iconTone, "neutral");
  assert.equal(card.pillTone, "neutral");
  assert.equal(card.pillDotState, "warn");
  assert.equal(card.headline, "本次运行已中断");
  assert.equal(card.pillLabel, "进展已保留");
  assert.doesNotMatch(card.subtitle ?? "", /应用关闭或重启/);
  assert.equal(card.nextActions[0]?.id, RESUME_INTERRUPTED_ACTION_ID);
  assert.equal(card.nextActions[0]?.label, "继续运行");
  assert.equal(card.nextActions[0]?.tone, "primary");

  const withProgress = makeMatter("int-2", {
    matterPhase: "interrupted",
    disposition: "needs_action",
    handoffBrief: {
      currentState: "已完成 42 项本地测试，正在检查鉴权模块",
      readiness: "needs_next_step",
      nextActions: [],
      source: "heuristic",
      generatedAt: 2000,
    },
  });
  const cardWithProgress = resolveHandoffCardPresentation(withProgress);
  assert.equal(cardWithProgress.subtitle, "已完成 42 项本地测试，正在检查鉴权模块");
  assert.equal(cardWithProgress.nextActions[0]?.id, RESUME_INTERRUPTED_ACTION_ID);

  const legacyCompleted = makeMatter("done-1", {
    matterPhase: "completed",
    disposition: "needs_action",
    bossSummary: "本轮交付已完成",
    handoffBrief: undefined,
  });
  const doneCard = resolveHandoffCardPresentation(legacyCompleted);
  assert.equal(doneCard.variant, "ready_to_close");
  assert.equal(doneCard.pillLabel, "可直接完成");
  assert.equal(doneCard.compactBar, true);

  const structuredBlocked = makeMatter("blk-1", {
    matterPhase: "completed",
    disposition: "needs_action",
    handoffBrief: {
      currentState: "隔离测试已通过，待在桌面主人会话完成安装与验收",
      readiness: "blocked",
      highlights: [
        { label: "源码核对", value: "1.0.0 与提交 f9932de 一致", status: "done" },
        { label: "待完成", value: "在桌面主人会话执行安装", status: "pending" },
      ],
      nextActions: [
        {
          id: "open-desktop",
          label: "打开 Keyline 桌面主人会话",
          kind: "open_link",
          href: "keyline://agent/agent%3Aowner?prefill=install",
          tone: "primary",
        },
      ],
      source: "agent_tool",
      generatedAt: 2000,
    },
  });
  const blockedCard = resolveHandoffCardPresentation(structuredBlocked);
  assert.equal(blockedCard.variant, "blocked");
  assert.equal(blockedCard.compactBar, false);
  assert.equal(blockedCard.highlights.length, 2);
  assert.equal(blockedCard.nextActions[0]?.kind, "open_link");
  assert.equal(blockedCard.nextActions[0]?.href, "keyline://agent/agent%3Aowner?prefill=install");

  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  assert.equal(xraySrc.includes("已代做默认决定"), false, "obsolete assumptions box is removed from Handoff card");
  assert.equal(xraySrc.includes("pp-handoff-highlights"), false, "duplicate prose highlights block is removed from in-thread Handoff bar");
  assert.equal(xraySrc.includes("pp-handoff-deliverables"), false, "duplicate deliverable chip wall is removed from in-thread Handoff bar");
  assert.equal(xraySrc.includes("pp-handoff-close-confirm"), true, "inline close-confirmation guard is present for open-loop matters");
  assert.equal(xraySrc.includes("MatterReplyInteractionProvider"), true, "thread wraps replies in MatterReplyInteractionProvider for ledger sync");
});

test("resolveHandoffCardPresentation enforces live ledger open-loop gate and synthesizes ledger actions", () => {
  const falseGreenMatter = makeMatter("mr-review-1", {
    matterPhase: "completed",
    disposition: "needs_action",
    handoffBrief: {
      currentState: "已逐条复核 14 个个人 MR，建议关 3 个、留 8 个、暂留 3 个。",
      readiness: "ready_to_close",
      highlights: [
        { label: "仍需确认", value: "Apple 回调切换、VIP 内购范围", status: "pending" },
      ],
      nextActions: [
        { id: "open-doc", label: "查看逐条复核依据", kind: "open_link", href: "keyline://artifact/art-1" },
      ],
      source: "agent_tool",
      generatedAt: 3000,
    },
    workingLedger: {
      version: 1,
      items: [
        { id: "it-1", title: "关闭 3 个过期 MR", status: "todo", updatedAt: 3000, source: "agent" },
      ],
      deliverables: [
        { id: "del-1", kind: "mr", label: "Glow !2374", status: "open", updatedAt: 3000, source: "auto" },
      ],
      decisions: [],
      turnDeltas: [],
      updatedAt: 3000,
    },
  });

  const gated = resolveHandoffCardPresentation(falseGreenMatter);
  assert.equal(gated.variant, "needs_next_step");
  assert.equal(gated.pillLabel, "未闭环");
  assert.equal(gated.confirmBeforeClose, true);
  assert.equal(gated.ledgerChipLabel, "进度 0/1");
  assert.match(gated.gateHeadline, /未闭环/);
  assert.equal(gated.ledgerSuggestedActions.length, 2);
  assert.match(gated.ledgerSuggestedActions[0].label, /继续「关闭 3 个过期 MR」/);

  // Once the user marks everything closed in the live ledger (and no pending highlights), gate flips to green ready_to_close
  const closedMatter = makeMatter("mr-review-2", {
    matterPhase: "completed",
    disposition: "needs_action",
    handoffBrief: {
      currentState: "已全部完成",
      readiness: "ready_to_close",
      nextActions: [],
      source: "agent_tool",
      generatedAt: 4000,
    },
    workingLedger: {
      version: 2,
      items: [
        { id: "it-1", title: "关闭 3 个过期 MR", status: "done", updatedAt: 4000, source: "user" },
      ],
      deliverables: [
        { id: "del-1", kind: "mr", label: "Glow !2374", status: "closed", updatedAt: 4000, source: "user" },
      ],
      decisions: [],
      turnDeltas: [],
      updatedAt: 4000,
    },
  });
  const ready = resolveHandoffCardPresentation(closedMatter);
  assert.equal(ready.variant, "ready_to_close");
  assert.equal(ready.confirmBeforeClose, false);
  assert.match(ready.gateHeadline, /已全部闭环（1\/1 项完成）/);
});

test("computeProjectNavActivityMap distinguishes running, pending confirmation, priority, and idle projects", () => {
  const matters = [
    // proj:running -> only actively running tasks
    makeMatter("r1", { task: { projectId: "proj:running" }, matterPhase: "running", disposition: "in_progress" }),
    makeMatter("r2", { task: { projectId: "proj:running" }, matterPhase: "planning", disposition: "in_progress" }),
    makeMatter("r3", { task: { projectId: "proj:running" }, disposition: "closed" }),

    // proj:pending -> waiting for user confirmation (decision card / completed unclosed / interrupted)
    makeMatter("p1", { task: { projectId: "proj:pending" }, matterPhase: "running", pendingDecisionCount: 1 }),

    // proj:both -> both running and pending confirmation; pending takes priority over running
    makeMatter("b1", { task: { projectId: "proj:both" }, matterPhase: "running", disposition: "in_progress" }),
    makeMatter("b2", { task: { projectId: "proj:both" }, matterPhase: "completed", disposition: "needs_action" }),

    // proj:idle -> only snoozed waiting and closed tasks (not running, not waiting confirmation)
    makeMatter("i1", { task: { projectId: "proj:idle" }, matterPhase: "completed", disposition: "waiting" }),
    makeMatter("i2", { task: { projectId: "proj:idle" }, matterPhase: "completed", disposition: "closed" }),

    // unassigned matter -> ignored
    makeMatter("u1", { matterPhase: "running", disposition: "in_progress" }),
  ];

  const activity = computeProjectNavActivityMap(matters);

  assert.deepEqual(activity.get("proj:running"), {
    state: "running",
    pendingCount: 0,
    runningCount: 2,
  });
  assert.deepEqual(activity.get("proj:pending"), {
    state: "pending",
    pendingCount: 1,
    runningCount: 0,
  });
  assert.deepEqual(activity.get("proj:both"), {
    state: "pending",
    pendingCount: 1,
    runningCount: 1,
  });
  assert.equal(activity.get("proj:idle"), undefined);

  assert.equal(formatProjectNavStatusSummary(activity.get("proj:running")), "2 项运行中");
  assert.equal(formatProjectNavStatusSummary(activity.get("proj:pending")), "1 项待确认");
  assert.equal(formatProjectNavStatusSummary(activity.get("proj:both")), "1 项待确认 · 1 项运行中");
  assert.equal(formatProjectNavStatusSummary(activity.get("proj:idle")), "");
});

test("sidebar project items use dot slot for live task status instead of project color and numeric badges", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const cssSrc = readDeskCss(path.join(repoRoot, "src/panels/paperclip-desk.css"));

  assert.match(workspaceSrc, /computeProjectNavActivityMap/);
  assert.match(workspaceSrc, /className="pp-project-nav-dot"\s+data-status=\{dotStatus\}/);
  assert.doesNotMatch(workspaceSrc, /pp-project-nav-count/);
  assert.doesNotMatch(workspaceSrc, /pp-project-nav-dot"\s+style=\{\{\s*background:\s*proj\.color/);

  assert.match(cssSrc, /\.pp-project-nav-dot\[data-status="running"\]/);
  assert.match(cssSrc, /\.pp-project-nav-dot\[data-status="pending"\]/);
  assert.doesNotMatch(cssSrc, /\.pp-project-nav-count\b/);
});

test("handling a pending matter does not auto-switch to another pending matter", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");

  assert.doesNotMatch(workspaceSrc, /\badvanceNextPendingMatter\b/);

  const dispositionStart = workspaceSrc.indexOf("const handleSetMatterDisposition = useCallback");
  const nextActionStart = workspaceSrc.indexOf("const handleTriggerMatterNextAction = useCallback");
  const retryRuntimeStart = workspaceSrc.indexOf("const handleRetryMatterWithRuntime = useCallback");
  assert.ok(dispositionStart > 0 && nextActionStart > dispositionStart && retryRuntimeStart > nextActionStart);

  const dispositionBody = workspaceSrc.slice(dispositionStart, nextActionStart);
  const nextActionBody = workspaceSrc.slice(nextActionStart, retryRuntimeStart);

  assert.doesNotMatch(dispositionBody, /\bsetSelectedTaskId\s*\(/);
  assert.doesNotMatch(dispositionBody, /\bsetXrayMatterId\s*\(/);
  assert.doesNotMatch(nextActionBody, /\bsetSelectedTaskId\s*\(/);
  assert.doesNotMatch(nextActionBody, /\bsetXrayMatterId\s*\(/);
});

test("resolveMatterStatusIconKind maps each task rail state to one unambiguous icon without stacking an unread dot", () => {
  assert.equal(resolveMatterStatusIconKind(makeMatter("unseen", {
    disposition: "needs_action",
    matterPhase: "completed",
    lastDeliveredAt: 2000,
    lastViewedAt: undefined,
  })), "unseen_reply");

  assert.equal(resolveMatterStatusIconKind(makeMatter("seen", {
    disposition: "needs_action",
    matterPhase: "completed",
    lastDeliveredAt: 2000,
    lastViewedAt: 2500,
  })), "seen_pending");

  assert.equal(resolveMatterStatusIconKind(makeMatter("decision", {
    disposition: "needs_action",
    matterPhase: "needs_boss",
    pendingDecisionCount: 1,
  })), "decision");

  assert.equal(resolveMatterStatusIconKind(makeMatter("interrupted", {
    disposition: "needs_action",
    matterPhase: "interrupted",
  })), "interrupted");

  assert.equal(resolveMatterStatusIconKind(makeMatter("running", {
    disposition: "in_progress",
    matterPhase: "running",
    task: { status: "running" },
  })), "in_progress");

  assert.equal(resolveMatterStatusIconKind(makeMatter("waiting", {
    disposition: "waiting",
    matterPhase: "completed",
  })), "waiting");

  assert.equal(resolveMatterStatusIconKind(makeMatter("closed", {
    disposition: "closed",
    matterPhase: "completed",
  })), "closed");

  assert.equal(resolveMatterStatusIconKind(makeMatter("cancelled", {
    disposition: "closed",
    matterPhase: "cancelled",
  })), "cancelled");
});

test("resolveMatterSidebarStatus cleanly separates in_progress (fixed blue), unseen_reply (green), and closed (neutral gray) across all task sidebars", () => {
  const running = resolveMatterSidebarStatus(
    makeMatter("running", { disposition: "in_progress", matterPhase: "running", task: { status: "running" } }),
    "推进中",
  );
  assert.deepEqual(running, {
    iconKind: "in_progress",
    iconTone: "busy",
    railTag: { label: "推进中", tone: "busy" },
    statusLabel: "推进中",
    statusTone: "busy",
  });

  const unseen = resolveMatterSidebarStatus(
    makeMatter("unseen", { disposition: "needs_action", matterPhase: "completed", lastDeliveredAt: 2000, lastViewedAt: undefined }),
    "已完成",
  );
  assert.deepEqual(unseen, {
    iconKind: "unseen_reply",
    iconTone: "ready",
    railTag: { label: "新回复", tone: "ready" },
    statusLabel: "新回复",
    statusTone: "ready",
  });

  const closed = resolveMatterSidebarStatus(
    makeMatter("closed", { disposition: "closed", matterPhase: "completed" }),
    "已完成",
  );
  assert.deepEqual(closed, {
    iconKind: "closed",
    iconTone: "done",
    railTag: null,
    statusLabel: "已完成",
    statusTone: "done",
  });

  const seen = resolveMatterSidebarStatus(
    makeMatter("seen", { disposition: "needs_action", matterPhase: "completed", lastDeliveredAt: 2000, lastViewedAt: 2500 }),
    "已完成",
  );
  assert.equal(seen.iconTone, "purple");
  assert.equal(seen.statusTone, "purple");
  assert.deepEqual(seen.railTag, { label: "已看未处理", tone: "purple" });

  const decision = resolveMatterSidebarStatus(
    makeMatter("decision", { disposition: "needs_action", matterPhase: "needs_boss", pendingDecisionCount: 1 }),
    "待确认",
  );
  assert.equal(decision.iconTone, "warn");
  assert.deepEqual(decision.railTag, { label: "待拍板", tone: "warn" });

  const interrupted = resolveMatterSidebarStatus(
    makeMatter("interrupted", { disposition: "needs_action", matterPhase: "interrupted" }),
    "已中断",
  );
  assert.equal(interrupted.iconTone, "warn");
  assert.deepEqual(interrupted.railTag, { label: "已中断", tone: "warn" });

  const waiting = resolveMatterSidebarStatus(
    makeMatter("waiting", { disposition: "waiting", matterPhase: "completed" }),
    "已完成",
  );
  assert.equal(waiting.iconTone, "muted");
  assert.deepEqual(waiting.railTag, { label: "等待中", tone: "muted" });

  const cancelled = resolveMatterSidebarStatus(
    makeMatter("cancelled", { disposition: "closed", matterPhase: "cancelled" }),
    "已终止",
  );
  assert.equal(cancelled.iconTone, "muted");
  assert.equal(cancelled.railTag, null);
  assert.equal(cancelled.statusLabel, "已终止");

  // Verify fixed semantic blue status tokens and neutral completed styling across all sidebars
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const tokensCss = fs.readFileSync(path.join(repoRoot, "packages/ui/tokens.css"), "utf8");
  const deskCss = readDeskCss(path.join(repoRoot, "src/panels/paperclip-desk.css"));
  const ledgerCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/matter-ledger.css"), "utf8");
  const viewsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");
  const partnerTasksSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PartnerTasksExtension.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const ledgerSrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterLedgerPanel.tsx"), "utf8");

  assert.match(tokensCss, /--keyline-status-error:\s*#ef4444;/);
  assert.match(tokensCss, /--keyline-status-destructive:\s*#ef4444;/);
  assert.match(tokensCss, /--keyline-status-success:\s*#22c55e;/);
  assert.match(tokensCss, /--keyline-status-warning:\s*#f59e0b;/);
  assert.match(tokensCss, /--keyline-status-info:\s*#3b82f6;/);
  assert.match(tokensCss, /--keyline-status-purple:\s*#8b5cf6;/);
  assert.match(tokensCss, /--keyline-dark-status-info:\s*#60a5fa;/);
  assert.match(tokensCss, /--keyline-dark-status-purple:\s*#a78bfa;/);
  assert.match(deskCss, /\.pp-subtask-status-icon\[data-tone="busy"\]\s*\{\s*color:\s*var\(--keyline-status-info/);
  assert.match(deskCss, /\.pp-subtask-status-icon\[data-tone="purple"\]\s*\{\s*color:\s*var\(--keyline-status-purple/);
  assert.match(deskCss, /\.pp-subtask-status-icon\[data-tone="done"\]\s*\{[^}]*--keyline-text-secondary/);
  assert.match(deskCss, /\.pp-task-rail-tag\[data-tone="busy"\][\s\S]*?--keyline-status-info/);
  assert.match(deskCss, /\.pp-task-rail-tag\[data-tone="ready"\][\s\S]*?--keyline-status-success/);
  assert.match(deskCss, /\.pp-task-rail-tag\[data-tone="purple"\][\s\S]*?--keyline-status-purple/);
  assert.match(deskCss, /\.pp-phase-pill\[data-tone="purple"\][\s\S]*?--keyline-status-purple/);
  assert.match(deskCss, /\.pp-dot\[data-state="busy"\][\s\S]*?--keyline-status-info-dot/);
  assert.match(deskCss, /\.pp-dot\[data-state="purple"\][\s\S]*?--keyline-status-purple-dot/);
  assert.match(deskCss, /\.pp-project-nav-dot\[data-status="running"\][\s\S]*?--keyline-status-info-dot/);
  assert.match(deskCss, /\.pp-composer-approval-dock\s*\{[^}]*background:\s*var\(--pp-paper-bg\);/);
  assert.match(ledgerCss, /\.pp-ledger-dot\[data-tone="busy"\][\s\S]*?--keyline-status-info-dot/);
  assert.match(ledgerCss, /\.pp-ledger-done-icon\s*\{[^}]*--keyline-text-secondary/);

  assert.match(viewsSrc, /if \(kind === "closed"\)[\s\S]*?data-tone="done"/);
  assert.match(viewsSrc, /if \(kind === "unseen_reply"\)[\s\S]*?data-tone="ready"/);
  assert.match(viewsSrc, /if \(kind === "seen_pending"\)[\s\S]*?data-tone="purple"/);
  assert.match(partnerTasksSrc, /resolveMatterSidebarStatus/);
  assert.match(partnerTasksSrc, /<MatterStatusGlyph kind=\{sidebarStatus\.iconKind\} \/>/);
  assert.match(xraySrc, /<SubtaskStatusGlyph status=/);
  assert.match(ledgerSrc, /function LedgerStatusIndicator/);
});

test("partitionTaskRailMatters orders needs_action -> waiting -> in_progress so autonomous running tasks sit at the bottom of open tasks", () => {
  const unseenUrgent = makeMatter("u-urgent", {
    disposition: "needs_action",
    matterPhase: "needs_boss",
    pendingDecisionCount: 1,
    lastDeliveredAt: 1000,
    lastViewedAt: undefined,
  });
  const unseenReply = makeMatter("u-reply", {
    disposition: "needs_action",
    matterPhase: "completed",
    lastDeliveredAt: 3000,
    lastViewedAt: undefined,
  });
  const seenPending = makeMatter("s-pending", {
    disposition: "needs_action",
    matterPhase: "completed",
    lastDeliveredAt: 2500,
    lastViewedAt: 2600,
  });
  const waitingSoon = makeMatter("w-soon", {
    disposition: "waiting",
    matterPhase: "completed",
    waitingMeta: { wakeAt: 10_000, onWakeAction: "notify", setAt: 1000 },
  });
  const waitingLater = makeMatter("w-later", {
    disposition: "waiting",
    matterPhase: "completed",
    waitingMeta: { wakeAt: 20_000, onWakeAction: "notify", setAt: 1000 },
  });
  const waitingNoWake = makeMatter("w-none", {
    disposition: "waiting",
    matterPhase: "completed",
  });
  const runningOlder = makeMatter("r-old", {
    disposition: "in_progress",
    matterPhase: "running",
    task: { id: "r-old", status: "running", updatedAt: 4000 },
  });
  const runningNewer = makeMatter("r-new", {
    disposition: "in_progress",
    matterPhase: "running",
    task: { id: "r-new", status: "running", updatedAt: 9000 },
  });
  const closedOlder = makeMatter("c-old", {
    disposition: "closed",
    matterPhase: "completed",
    closedAt: 1500,
  });
  const closedNewer = makeMatter("c-new", {
    disposition: "closed",
    matterPhase: "completed",
    closedAt: 8500,
  });

  const partitioned = partitionTaskRailMatters([
    runningOlder,
    closedOlder,
    waitingNoWake,
    seenPending,
    runningNewer,
    waitingLater,
    unseenReply,
    closedNewer,
    waitingSoon,
    unseenUrgent,
  ]);

  assert.deepEqual(
    partitioned.openOrdered.map((m) => m.task.id),
    [
      "u-urgent",
      "u-reply",
      "s-pending",
      "w-soon",
      "w-later",
      "w-none",
      "r-new",
      "r-old",
    ],
  );
  assert.deepEqual(
    partitioned.closed.map((m) => m.task.id),
    ["c-new", "c-old"],
  );
});

test("resolveMatterInteractionState strictly separates awaiting_approval from needs_review across backend, rail, header, and thread", () => {
  const midRunPermission = makeMatter("perm-mid-run", {
    disposition: "in_progress",
    matterPhase: "running",
    pendingDecisionCount: 1,
    lastDeliveredAt: 1000,
    lastViewedAt: 5000,
    task: { id: "perm-mid-run", status: "running" },
  });
  assert.equal(
    resolveMatterInteractionState(midRunPermission, { pendingApprovalCount: 1, hasActiveLeadTurn: true }),
    "awaiting_approval",
  );
  assert.equal(canMarkMatterComplete("awaiting_approval"), false);
  // A mid-run permission prompt is NOT a post-turn review delivery (neither unseen nor viewed-pending).
  assert.equal(isMatterUnseen(midRunPermission), false);
  assert.equal(isMatterViewedPending(midRunPermission), false);

  const postTurnApproval = makeMatter("approval-paused", {
    disposition: "needs_action",
    matterPhase: "needs_boss",
    pendingDecisionCount: 1,
  });
  assert.equal(
    resolveMatterInteractionState(postTurnApproval, { pendingApprovalCount: 1, hasActiveLeadTurn: false }),
    "awaiting_approval",
  );

  const activeTurnBeforePhaseSync = makeMatter("active-turn", {
    disposition: "needs_action",
    matterPhase: "completed",
    pendingDecisionCount: 0,
  });
  assert.equal(
    resolveMatterInteractionState(activeTurnBeforePhaseSync, { pendingApprovalCount: 0, hasActiveLeadTurn: true }),
    "in_progress",
  );
  assert.equal(canMarkMatterComplete("in_progress"), false);
  // Header badge with live active turn falls back to "推进中" instead of stale "已完成".
  const liveActiveStatus = resolveMatterSidebarStatus(activeTurnBeforePhaseSync, "已完成", {
    pendingApprovalCount: 0,
    hasActiveLeadTurn: true,
  });
  assert.equal(liveActiveStatus.statusTone, "busy");
  assert.equal(liveActiveStatus.statusLabel, "推进中");

  const settledNeedsReview = makeMatter("settled", {
    disposition: "needs_action",
    matterPhase: "completed",
    pendingDecisionCount: 0,
    lastDeliveredAt: 3000,
    lastViewedAt: undefined,
  });
  assert.equal(
    resolveMatterInteractionState(settledNeedsReview, { pendingApprovalCount: 0, hasActiveLeadTurn: false }),
    "needs_review",
  );
  assert.equal(canMarkMatterComplete("needs_review"), true);

  // Even after briefly viewing an awaiting_approval matter, it stays pinned ABOVE unseen needs_review matters.
  const myTurn = partitionMyTurnMatters([settledNeedsReview, midRunPermission]);
  assert.deepEqual(myTurn.awaitingApproval.map((m) => m.task.id), ["perm-mid-run"]);
  assert.deepEqual(myTurn.unseen.map((m) => m.task.id), ["settled"]);
  assert.deepEqual(myTurn.viewedPending.map((m) => m.task.id), []);
  assert.deepEqual(myTurn.allMyTurn.map((m) => m.task.id), ["perm-mid-run", "settled"]);

  const badge = computeTasksNavBadgeSummary([settledNeedsReview, midRunPermission], []);
  assert.equal(badge.awaitingApprovalCount, 1);
  assert.equal(badge.unseenCount, 2);
  assert.equal(badge.viewedPendingCount, 0);
  assert.equal(badge.hasUrgent, true);

  const settledWaiting = makeMatter("waiting", {
    disposition: "waiting",
    matterPhase: "completed",
    pendingDecisionCount: 0,
  });
  assert.equal(
    resolveMatterInteractionState(settledWaiting, { pendingApprovalCount: 0, hasActiveLeadTurn: false }),
    "waiting",
  );
  assert.equal(canMarkMatterComplete("waiting"), true);

  const closedMatter = makeMatter("closed", {
    disposition: "closed",
    matterPhase: "completed",
    pendingDecisionCount: 0,
  });
  assert.equal(
    resolveMatterInteractionState(closedMatter, { pendingApprovalCount: 0, hasActiveLeadTurn: false }),
    "closed",
  );
  assert.equal(canMarkMatterComplete("closed"), false);

  // Structural wiring guards: single interactionState drives approval dock, handoff card, header & rail close actions, and backend inbox
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const viewsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");
  const storeSrc = fs.readFileSync(path.join(repoRoot, "packages/agent/store.ts"), "utf8");

  assert.match(xraySrc, /const interactionState = resolveMatterInteractionState\(matter, interactionCtx\);/);
  assert.match(xraySrc, /if \(interactionState !== "needs_review" && interactionState !== "waiting"\) return null;/);
  assert.match(xraySrc, /\{interactionState === "awaiting_approval" && \(\s*<ComposerApprovalDock/);
  assert.match(xraySrc, /const showMarkCompleteAction = canMarkMatterComplete\(interactionState\)/);
  assert.match(viewsSrc, /const canCloseCtx = canMarkMatterComplete\(ctxState\);/);
  assert.match(storeSrc, /const interactionState: MatterInteractionState =/);
  assert.match(storeSrc, /=== "needs_review";/);
});
