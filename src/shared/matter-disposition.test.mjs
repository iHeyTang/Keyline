import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readDeskCss } from "../panels/read-desk-css.mjs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  canMarkMatterComplete,
  canShelveMatter,
  computeAutomationRuleActivityMap,
  computeProjectNavActivityMap,
  computeTasksNavBadgeSummary,
  formatProjectNavStatusSummary,
  formatWaitingSummary,
  isActionableUrgentInboxItem,
  isAutomatedMatter,
  isCollapsedAutomationMatter,
  isMatterUnseen,
  isMatterViewedPending,
  partitionMyTurnMatters,
  partitionTaskRailMatters,
  resolveMatterDisposition,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
  resolveMatterStatusIconKind,
  selectTaskRailMatters,
  selectExternalPendingInboxItems,
  splitTaskRailActiveMatters,
} from "./matter-disposition.ts";

function makeMatter(id, overrides = {}) {
  const { task: taskOverrides, ...rest } = overrides;
  return {
    task: {
      id,
      title: `任务 ${id}`,
      text: "body",
      status: "completed",
      createdAt: 1000,
      updatedAt: 2000,
      finishedAt: 2000,
      ...(taskOverrides ?? {}),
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
    ...rest,
  };
}

test("cached task lists preserve a newer routine report and keep approval or manual rows visible", () => {
  const schedule = (id, scheduledAt, overrides = {}) => makeMatter(id, {
    ...overrides,
    task: { orgId: "org-1", scheduleId: "schedule", scheduledAt, scheduleListMode: "routine", ...overrides.task },
  });
  const matters = [
    schedule("late", 10, { lastDeliveredAt: 90 }),
    schedule("latest", 20),
    schedule("quiet", 30, { task: { scheduleListMode: "quiet" } }),
    schedule("manual", 40, { task: { scheduleListMode: undefined } }),
    schedule("other-rule", 15, { task: { scheduleId: "another" } }),
    schedule("other-org", 15, { task: { orgId: "org-2" } }),
    schedule("approval", 5, { pendingDecisionCount: 1, task: { scheduleListMode: "quiet" } }),
  ];
  const visible = selectTaskRailMatters(matters);
  assert.deepEqual(visible.map(matter => matter.task.id), ["latest", "manual", "other-rule", "other-org", "approval"]);
  assert.equal(computeTasksNavBadgeSummary(visible, []).newReplyCount, 4);
  assert.equal(computeTasksNavBadgeSummary(visible, []).awaitingApprovalCount, 1);
});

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

test("thread stops cleanly at the agent reply without host handoff footer or duplicate progress bars", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const ledgerSrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterLedgerPanel.tsx"), "utf8");
  const mdSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentMarkdown.tsx"), "utf8");
  assert.equal(xraySrc.includes("pp-handoff-stream-card"), false, "host bottom handoff card is removed from chat thread");
  assert.equal(xraySrc.includes("MatterTurnLedgerDeltaBadge"), false, "async in-stream progress bar is removed from chat thread");
  assert.equal(xraySrc.includes("MatterLedgerContextStrip"), false, "duplicate pinned context strip above chat thread is removed");
  assert.equal(ledgerSrc.includes("pp-overview-progress-bar"), false, "fake percentage progress bar is removed from overview panel");
  assert.equal(ledgerSrc.includes("pp-overview-tabs"), false, "nested secondary tabs are removed from minimalist single-page overview");
  assert.equal(ledgerSrc.includes("renderTaskInfo"), false, "duplicate Task Info section is removed from minimalist single-page overview");
  assert.equal(xraySrc.includes("MatterReplyInteractionProvider"), true, "thread wraps replies in MatterReplyInteractionProvider for inline A2UI & cards");
  assert.equal(xraySrc.includes("ledgerStats.headerChipLabel"), true, "top header shows actionable open-loop / scope-drift chip when needed");
  assert.equal(mdSrc.includes("InlineA2UICard"), true, "AgentMarkdown renders inline ```a2ui agent receipts");
});

test("project dots follow the first active task in each project, including read and unread urgent rows", () => {
  const row = (id, overrides) => makeMatter(id, { task: { projectId: "p" }, ...overrides });
  const ordered = [
    [row("approval", { matterPhase: "running", pendingDecisionCount: 2 }), "warn", "待确认"],
    [row("blocked", { matterPhase: "needs_boss" }), "warn", "待确认"],
    [row("new", { lastDeliveredAt: 4000 }), "ready", "新回复"],
    [row("interrupted", { matterPhase: "interrupted", lastViewedAt: 2000 }), "warn", "已中断"],
    [row("seen", { lastViewedAt: 2000 }), "purple", "已看未处理"],
    [row("running", { matterPhase: "running" }), "busy", "推进中"],
  ];
  const inactive = [
    row("shelved", { disposition: "waiting" }),
    row("closed", { disposition: "closed" }),
    row("cancelled", { matterPhase: "cancelled" }),
  ];
  for (const [i, [top, tone, label]] of ordered.entries()) {
    const rows = [...inactive, ...ordered.slice(i).map(([matter]) => matter).reverse()];
    const summary = computeProjectNavActivityMap(rows).get("p");
    const [first] = partitionTaskRailMatters(rows).activeOrdered;
    assert.equal(first.task.id, top.task.id);
    assert.equal(summary.tone, tone, top.task.id);
    assert.equal(summary.tone, resolveMatterSidebarStatus(first).statusTone);
    assert.ok(formatProjectNavStatusSummary(summary).startsWith(`${i === 0 ? 2 : 1} 项${label}`));
  }
  assert.equal(computeProjectNavActivityMap(inactive).size, 0);
  assert.equal(formatProjectNavStatusSummary(undefined), "");
});

test("project status and tooltip follow view receipts independently of other projects", () => {
  const reply = makeMatter("reply", { task: { projectId: "a" } });
  const others = [
    makeMatter("running", { task: { projectId: "a" }, matterPhase: "running" }),
    makeMatter("approval", { task: { projectId: "b" }, pendingDecisionCount: 1 }),
    makeMatter("queued", { task: { projectId: "c", cloudQueued: true }, disposition: "in_progress" }),
    makeMatter("unassigned", { pendingDecisionCount: 1 }),
  ];
  const before = computeProjectNavActivityMap([...others, reply]);
  assert.equal(before.size, 3);
  assert.equal(before.get("a").tone, "ready");
  assert.equal(formatProjectNavStatusSummary(before.get("a")), "1 项新回复 · 1 项推进中");
  assert.equal(before.get("b").tone, "warn");
  assert.equal(before.get("c").tone, "muted");
  assert.equal(formatProjectNavStatusSummary(before.get("c")), "1 项等待电脑上线");
  const after = computeProjectNavActivityMap([...others, { ...reply, lastViewedAt: reply.lastDeliveredAt }]);
  assert.equal(after.get("a").tone, "purple");
  assert.equal(formatProjectNavStatusSummary(after.get("a")), "1 项已看未处理 · 1 项推进中");
  const closed = computeProjectNavActivityMap([...others, { ...reply, disposition: "closed" }]);
  assert.equal(closed.get("a").tone, "busy");
});

test("collapsed automation runs never leak into Space sidebar dots or desktop Tasks nav badge", () => {
  const manualRunning = makeMatter("manual-running", {
    task: { projectId: "superun" },
    matterPhase: "running",
    disposition: "in_progress",
  });
  const autoAwaitingApproval = makeMatter("auto-approval", {
    task: {
      projectId: "superun",
      scheduleId: "sched-1",
      automationSource: { kind: "schedule", ruleId: "sched-1" },
    },
    matterPhase: "running",
    pendingDecisionCount: 1,
  });
  const autoNeedsBoss = makeMatter("auto-needs-boss", {
    task: {
      projectId: "superun",
      automationSource: { kind: "signal_flow", ruleId: "flow-1" },
    },
    matterPhase: "needs_boss",
  });
  const inboxForAuto = {
    id: "in-auto-1",
    kind: "decision",
    status: "pending",
    title: "自动化待审批",
    summary: "",
    rootTaskId: "auto-approval",
    createdAt: 1000,
  };
  const standaloneExternal = {
    id: "in-ext-1",
    kind: "decision",
    status: "pending",
    title: "外部私聊审批",
    summary: "",
    createdAt: 1000,
  };

  // Space dot only reflects manual/visible tasks in superun (busy blue, NOT ghost yellow warn)
  const activity = computeProjectNavActivityMap([manualRunning, autoAwaitingApproval, autoNeedsBoss]);
  assert.equal(activity.get("superun")?.tone, "busy");
  assert.equal(formatProjectNavStatusSummary(activity.get("superun")), "1 项推进中");

  // Once user explicitly intervenes in an automation run, it promotes into the Space and lights up the dot
  const promotedActivity = computeProjectNavActivityMap([
    manualRunning,
    { ...autoAwaitingApproval, userIntervened: true },
  ]);
  assert.equal(promotedActivity.get("superun")?.tone, "warn");

  // Desktop Tasks nav badge excludes collapsed automation runs and their approval inbox items,
  // while keeping standalone external inbox items and user-intervened runs.
  const desktopBadge = computeTasksNavBadgeSummary(
    [manualRunning, autoAwaitingApproval, autoNeedsBoss],
    [inboxForAuto, standaloneExternal],
    { excludeCollapsedAutomations: true },
  );
  assert.equal(desktopBadge.total, 1);
  assert.equal(desktopBadge.decisionCount, 1);
  assert.equal(desktopBadge.externalPendingCount, 1);

  const promotedBadge = computeTasksNavBadgeSummary(
    [manualRunning, { ...autoAwaitingApproval, userIntervened: true }, autoNeedsBoss],
    [inboxForAuto, standaloneExternal],
    { excludeCollapsedAutomations: true },
  );
  assert.equal(promotedBadge.total, 2);
  assert.equal(promotedBadge.decisionCount, 2);
});

test("sidebar project items use dot slot for live task status instead of project color and numeric badges", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const cssSrc = readDeskCss(path.join(repoRoot, "src/panels/paperclip-desk.css"));

  assert.match(workspaceSrc, /computeProjectNavActivityMap\(matters\)/);
  assert.equal(workspaceSrc.match(/const dotStatus = activity\?\.tone \?\? "idle"/g)?.length, 2);
  assert.match(workspaceSrc, /className="pp-project-nav-dot"\s+data-status=\{dotStatus\}/);
  assert.doesNotMatch(workspaceSrc, /pp-project-nav-count/);
  assert.doesNotMatch(workspaceSrc, /pp-project-nav-dot"\s+style=\{\{\s*background:\s*proj\.color/);

  assert.match(cssSrc, /\.pp-project-nav-dot\[data-status="busy"\]::after/);
  assert.match(cssSrc, /\.pp-project-nav-dot\[data-status="warn"\]\s*\{[^}]*--keyline-status-warning-dot/);
  assert.match(cssSrc, /\.pp-project-nav-dot\[data-status="ready"\]\s*\{[^}]*--keyline-status-success-dot/);
  assert.match(cssSrc, /\.pp-project-nav-dot\[data-status="purple"\]\s*\{[^}]*--keyline-status-purple-dot/);
  assert.doesNotMatch(cssSrc, /\.pp-project-nav-count\b/);
});

test("handling a pending matter does not auto-switch to another pending matter", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");

  assert.doesNotMatch(workspaceSrc, /\badvanceNextPendingMatter\b/);

  const dispositionStart = workspaceSrc.indexOf("const handleSetMatterDisposition = useCallback");
  const retryRuntimeStart = workspaceSrc.indexOf("const handleRetryMatterWithRuntime = useCallback");
  assert.ok(dispositionStart > 0 && retryRuntimeStart > dispositionStart);

  const dispositionBody = workspaceSrc.slice(dispositionStart, retryRuntimeStart);

  assert.doesNotMatch(dispositionBody, /\bsetSelectedTaskId\s*\(/);
  assert.doesNotMatch(dispositionBody, /\bsetXrayMatterId\s*\(/);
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
  })), "shelved");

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
  assert.deepEqual(decision.railTag, { label: "待确认", tone: "warn" });

  const interrupted = resolveMatterSidebarStatus(
    makeMatter("interrupted", { disposition: "needs_action", matterPhase: "interrupted" }),
    "已中断",
  );
  assert.equal(interrupted.iconTone, "warn");
  assert.deepEqual(interrupted.railTag, { label: "已中断", tone: "warn" });

  const waiting = resolveMatterSidebarStatus(
    makeMatter("waiting", { disposition: "waiting", matterPhase: "completed", waitingMeta: { setAt: 2000, wakeAt: 5000 } }),
    "已完成",
  );
  assert.equal(waiting.iconKind, "shelved", "an optional reminder must not replace the pause icon with a clock");
  assert.equal(waiting.iconTone, "muted");
  assert.deepEqual(waiting.railTag, { label: "已搁置", tone: "muted" });
  assert.equal(waiting.statusLabel, "已搁置");
  assert.equal(canShelveMatter("needs_review"), true);
  assert.equal(canShelveMatter("waiting"), false);
  assert.equal(canShelveMatter("in_progress"), false);
  assert.equal(canShelveMatter("awaiting_approval"), false);
  assert.equal(canShelveMatter("closed"), false);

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
  const glyphSrc = fs.readFileSync(path.join(repoRoot, "src/shared/MatterStatusGlyph.tsx"), "utf8");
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
  assert.match(deskCss, /\.pp-project-nav-dot\[data-status="busy"\][\s\S]*?--keyline-status-info-dot/);
  assert.match(deskCss, /\.pp-composer-approval-dock\s*\{[^}]*background:\s*var\(--pp-paper-bg\);/);
  assert.match(ledgerCss, /\.pp-ledger-dot\[data-tone="busy"\][\s\S]*?--keyline-status-info-dot/);
  assert.match(ledgerCss, /\.pp-ledger-done-icon\s*\{[^}]*--keyline-text-secondary/);

  assert.match(viewsSrc, /export \{ MatterStatusGlyph \}/);
  assert.match(glyphSrc, /if \(kind === "closed"\)[\s\S]*?data-tone="done"/);
  assert.match(glyphSrc, /if \(kind === "unseen_reply"\)[\s\S]*?data-tone="ready"/);
  assert.match(glyphSrc, /if \(kind === "seen_pending"\)[\s\S]*?data-tone="purple"/);
  assert.match(glyphSrc, /if \(kind === "shelved".*\)\s*\{\s*return <PauseCircleGlyph/);
  assert.match(viewsSrc, /confirmAction\("shelve"\)[^<]*<PauseCircleGlyph/);
  assert.match(xraySrc, /composerStateTone === "waiting" \? \(\s*<PauseCircleGlyph/);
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
    partitioned.activeOrdered.map((m) => m.task.id),
    [
      "u-urgent",
      "u-reply",
      "s-pending",
      "r-new",
      "r-old",
    ],
  );
  assert.deepEqual(
    partitioned.waiting.map((m) => m.task.id),
    [
      "w-soon",
      "w-later",
      "w-none",
    ],
  );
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
  assert.match(xraySrc, /\{interactionState === "awaiting_approval" && \(\s*<ComposerApprovalDock/);
  assert.match(xraySrc, /const showComposerComplete = !isGlobalLobby && !embedded && !composerStateTone && canMarkMatterComplete\(interactionState\)/);
  assert.match(viewsSrc, /const setupPending = isPartnerSetupPending\(matter\);\s*const canComplete = !setupPending && canMarkMatterComplete\(state\);/);
  assert.match(storeSrc, /const interactionState: MatterInteractionState =/);
  assert.match(storeSrc, /=== "needs_review";/);
});

test("Matters waiting on active host async commands stay in_progress and display 后台执行中 when idle between turns", () => {
  const asyncCmd = {
    jobId: "acmd_24aa8bebf3",
    label: "BU1 完结校验 → 触发 BU5",
    command: "node deploy-watch.mjs",
    cwd: "/tmp",
    agentId: "agent:dev",
    channelId: "channel:general",
    rootTaskId: "matter-async",
    startedAt: 1_000,
    timeoutSec: 1_800,
    logPath: "/tmp/acmd_24aa8bebf3.log",
    outputBytes: 128,
    wakeOnComplete: true,
  };
  const waitingOnHostCmd = makeMatter("matter-async", {
    disposition: "in_progress",
    matterPhase: "running",
    task: { id: "matter-async", status: "completed" },
    activeAsyncCommands: [asyncCmd],
  });

  assert.equal(resolveMatterInteractionState(waitingOnHostCmd, { hasActiveLeadTurn: false }), "in_progress");
  assert.equal(canMarkMatterComplete(resolveMatterInteractionState(waitingOnHostCmd)), false);

  const idleBetweenTurns = resolveMatterSidebarStatus(waitingOnHostCmd, "执行中", { hasActiveLeadTurn: false });
  assert.equal(idleBetweenTurns.statusTone, "busy");
  assert.equal(idleBetweenTurns.iconKind, "in_progress");
  assert.equal(idleBetweenTurns.statusLabel, "后台执行中");
  assert.deepEqual(idleBetweenTurns.railTag, { label: "后台执行中", tone: "busy" });

  // While a lead turn is actively executing alongside an async command, keep the turn's phase label
  const midTurnStatus = resolveMatterSidebarStatus(waitingOnHostCmd, "执行中", { hasActiveLeadTurn: true });
  assert.equal(midTurnStatus.statusTone, "busy");
  assert.equal(midTurnStatus.statusLabel, "执行中");
});

test("matter-owned plan_review items never leak into external task-rail rows or urgent tray/pet badges", () => {
  const runningMatter = makeMatter("m-running", {
    matterPhase: "running",
    disposition: "in_progress",
    task: { status: "running", updatedAt: 4_000 },
  });
  const waitingMatter = makeMatter("m-waiting", {
    disposition: "waiting",
    waitingMeta: { reason: "schedule", wakeAt: 9_000 },
  });
  const closedMatter = makeMatter("m-closed", {
    disposition: "closed",
    closedAt: 5_000,
  });
  const awaitingApprovalMatter = makeMatter("m-approval", {
    matterPhase: "needs_boss",
    pendingDecisionCount: 1,
    disposition: "needs_action",
  });

  const matterPlanRunning = {
    id: "inbox:plan:doc-1:v1",
    kind: "plan_review",
    title: "superun 外链流量归因与转化统计标准化方案",
    summary: "标准化方案",
    status: "pending",
    rootTaskId: "m-running",
    createdAt: 2_000,
    updatedAt: 2_000,
  };
  const matterPlanWaiting = {
    ...matterPlanRunning,
    id: "inbox:plan:doc-2:v1",
    rootTaskId: "m-waiting",
  };
  const matterPlanClosed = {
    ...matterPlanRunning,
    id: "inbox:plan:doc-3:v1",
    rootTaskId: "m-closed",
  };
  const matterPlanOrphan = {
    ...matterPlanRunning,
    id: "inbox:plan:doc-4:v1",
    rootTaskId: "m-archived-outside-page",
  };
  const standaloneChatPlan = {
    id: "inbox:plan:doc-chat:v1",
    kind: "plan_review",
    title: "直聊独立方案",
    summary: "来自 1:1 对话",
    status: "pending",
    channelId: "channel:general",
    createdAt: 3_000,
    updatedAt: 3_000,
  };
  const matterDecision = {
    id: "inbox:decision:ap-matter",
    kind: "decision",
    title: "任务内审批",
    summary: "待确认",
    status: "pending",
    rootTaskId: "m-approval",
    createdAt: 3_500,
    updatedAt: 3_500,
  };
  const externalDecision = {
    id: "inbox:decision:ap-ext",
    kind: "decision",
    title: "飞书外发审批",
    summary: "待确认",
    status: "pending",
    channelId: "channel:feishu",
    createdAt: 3_800,
    updatedAt: 3_800,
  };

  assert.equal(isActionableUrgentInboxItem(matterPlanRunning), false);
  assert.equal(isActionableUrgentInboxItem(matterPlanWaiting), false);
  assert.equal(isActionableUrgentInboxItem(matterPlanClosed), false);
  assert.equal(isActionableUrgentInboxItem(matterPlanOrphan), false);
  assert.equal(isActionableUrgentInboxItem(standaloneChatPlan), false);
  assert.equal(isActionableUrgentInboxItem(matterDecision), true);
  assert.equal(isActionableUrgentInboxItem(externalDecision), true);
  assert.equal(isActionableUrgentInboxItem({ ...standaloneChatPlan, status: "resolved" }), false);

  const matters = [runningMatter, waitingMatter, closedMatter, awaitingApprovalMatter];
  const external = selectExternalPendingInboxItems(
    [
      matterPlanRunning,
      matterPlanWaiting,
      matterPlanClosed,
      matterPlanOrphan,
      standaloneChatPlan,
      matterDecision,
      externalDecision,
    ],
    matters,
  );
  assert.deepEqual(
    external.map((item) => item.id),
    ["inbox:decision:ap-ext"],
  );

  // Legacy planning/triaged phases normalize to "推进中" rather than "规划中"/"已立项"
  const legacyPlanning = resolveMatterSidebarStatus(makeMatter("m-legacy-plan", {
    matterPhase: "planning",
    disposition: "in_progress",
    task: { status: "running" },
  }));
  assert.equal(legacyPlanning.statusLabel, "推进中");
  assert.equal(legacyPlanning.railTag?.label, "推进中");
  const legacyTriaged = resolveMatterSidebarStatus(makeMatter("m-legacy-triaged", {
    matterPhase: "triaged",
    disposition: "in_progress",
    task: { status: "queued" },
  }));
  assert.equal(legacyTriaged.statusLabel, "推进中");
  assert.equal(legacyTriaged.railTag?.label, "推进中");

  // Badge counts only m-approval (awaitingApproval) + 2 genuine external items, never matter-owned plans
  const badge = computeTasksNavBadgeSummary(matters, [
    matterPlanRunning,
    matterPlanClosed,
    matterDecision,
  ]);
  assert.equal(badge.externalPendingCount, 0);
  assert.equal(badge.awaitingApprovalCount, 1);
  assert.equal(badge.total, 1);

  const badgeNoUrgent = computeTasksNavBadgeSummary([runningMatter, closedMatter], [
    matterPlanRunning,
    matterPlanClosed,
  ]);
  assert.equal(badgeNoUrgent.total, 0);
  assert.equal(badgeNoUrgent.hasUrgent, false);

  // Wiring guard: both workspace window and desktop pet use isActionableUrgentInboxItem
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const petSrc = fs.readFileSync(path.join(repoRoot, "src/panels/DesktopPetWindow.tsx"), "utf8");
  assert.match(workspaceSrc, /inboxItems\.filter\(isActionableUrgentInboxItem\)/);
  assert.match(petSrc, /pendingInboxItems\.filter\(isActionableUrgentInboxItem\)/);
});

test("manually stopped conversation turn (matterPhase=stopped) stays open in needs_review while cancelled matter closes", () => {
  const stoppedTurn = makeMatter("stopped-turn", {
    matterPhase: "stopped",
    disposition: "needs_action",
    lastDeliveredAt: 5000,
    lastViewedAt: 5000,
    bossSummary: "已停止当前回复",
    task: { status: "stopped" },
  });
  const cancelledMatter = makeMatter("cancelled-matter", {
    matterPhase: "cancelled",
    disposition: "closed",
    closedAt: 6000,
    task: { status: "stopped" },
  });

  assert.equal(resolveMatterInteractionState(stoppedTurn), "needs_review");
  assert.equal(canShelveMatter(resolveMatterInteractionState(stoppedTurn)), true);
  assert.equal(canMarkMatterComplete(resolveMatterInteractionState(stoppedTurn)), true);
  assert.equal(isMatterUnseen(stoppedTurn), false);
  const stoppedSidebar = resolveMatterSidebarStatus(stoppedTurn, "已停止");
  assert.equal(stoppedSidebar.iconKind, "seen_pending");
  assert.equal(stoppedSidebar.statusTone, "purple");
  assert.equal(stoppedSidebar.statusLabel, "已看未处理");

  assert.equal(resolveMatterInteractionState(cancelledMatter), "closed");
  const cancelledSidebar = resolveMatterSidebarStatus(cancelledMatter, "已终止");
  assert.equal(cancelledSidebar.iconKind, "cancelled");
  assert.equal(cancelledSidebar.statusLabel, "已终止");

  const rail = partitionTaskRailMatters([stoppedTurn, cancelledMatter]);
  assert.deepEqual(rail.myTurn.allMyTurn.map((m) => m.task.id), ["stopped-turn"]);
  assert.deepEqual(rail.closed.map((m) => m.task.id), ["cancelled-matter"]);

  const badge = computeTasksNavBadgeSummary([stoppedTurn, cancelledMatter], []);
  assert.equal(badge.hasUrgent, false);
  assert.equal(badge.unseenCount, 0);
  assert.equal(badge.viewedPendingCount, 1);
});

test("a cloud queue receipt is not presented as an active local task", () => {
  const queued = makeMatter("queued", {
    disposition: "in_progress", task: { status: "queued", cloudQueued: true },
  });
  const pending = resolveMatterSidebarStatus(queued);
  assert.equal(resolveMatterStatusIconKind(queued), "waiting");
  assert.equal(pending.iconKind, "waiting");
  assert.equal(pending.statusLabel, "等待电脑上线");
  assert.equal(pending.statusTone, "muted");
});

test("splitTaskRailActiveMatters isolates un-intervened automated runs, promotes user-intervened runs, and protects urgent runs from batch clear", () => {
  const manual = makeMatter("manual", { lastDeliveredAt: 1000 });
  const promoted = makeMatter("sched-promoted", {
    lastDeliveredAt: 5000,
    userIntervened: true,
    task: { scheduleId: "sched-1", automationSource: { kind: "schedule", ruleId: "sched-1" } },
  });
  const schedApproval = makeMatter("sched-approval", {
    pendingDecisionCount: 1,
    matterPhase: "running",
    lastDeliveredAt: 6000,
    task: { scheduleId: "sched-2", automationSource: { kind: "schedule", ruleId: "sched-2" } },
  });
  const schedBlocked = makeMatter("sched-blocked", {
    matterPhase: "needs_boss",
    lastDeliveredAt: 5500,
    task: { scheduleId: "sched-3", automationSource: { kind: "schedule", ruleId: "sched-3" } },
  });
  const schedInterrupted = makeMatter("sched-interrupted", {
    matterPhase: "interrupted",
    lastDeliveredAt: 5200,
    task: { scheduleId: "sched-4", automationSource: { kind: "schedule", ruleId: "sched-4" } },
  });
  const schedNew = makeMatter("sched-new", {
    lastDeliveredAt: 4000,
    task: { scheduleId: "sched-5", automationSource: { kind: "schedule", ruleId: "sched-5" } },
  });
  const watcherSeen = makeMatter("watcher-seen", {
    lastDeliveredAt: 3000,
    lastViewedAt: 3500,
    task: { automationSource: { kind: "watcher", ruleId: "watch-1" } },
  });
  const schedStopped = makeMatter("sched-stopped", {
    matterPhase: "stopped",
    lastDeliveredAt: 2500,
    lastViewedAt: 2600,
    task: { status: "stopped", scheduleId: "sched-6", automationSource: { kind: "schedule", ruleId: "sched-6" } },
  });
  const schedRunning = makeMatter("sched-running", {
    matterPhase: "running",
    disposition: "in_progress",
    task: { status: "running", scheduleId: "sched-7", automationSource: { kind: "schedule", ruleId: "sched-7" } },
  });

  assert.equal(isAutomatedMatter(manual), false);
  assert.equal(isAutomatedMatter(promoted), true);
  assert.equal(isCollapsedAutomationMatter(promoted), false);
  assert.equal(isCollapsedAutomationMatter(schedNew), true);
  assert.equal(isCollapsedAutomationMatter(watcherSeen), true);

  const partitioned = partitionTaskRailMatters([
    manual,
    promoted,
    schedApproval,
    schedBlocked,
    schedInterrupted,
    schedNew,
    watcherSeen,
    schedStopped,
    schedRunning,
  ]);
  const split = splitTaskRailActiveMatters(partitioned.activeOrdered);

  assert.deepEqual(split.primary.map((m) => m.task.id), ["sched-promoted", "manual"]);
  assert.deepEqual(split.automated.map((m) => m.task.id), [
    "sched-approval",
    "sched-blocked",
    "sched-interrupted",
    "sched-new",
    "watcher-seen",
    "sched-stopped",
    "sched-running",
  ]);
  assert.equal(split.automatedSummary.total, 7);
  assert.equal(split.automatedSummary.decisionCount, 2);
  assert.equal(split.automatedSummary.interruptedCount, 1);
  assert.equal(split.automatedSummary.urgentCount, 3);
  assert.equal(split.automatedSummary.newReplyCount, 1);
  assert.equal(split.automatedSummary.viewedPendingCount, 2);
  assert.equal(split.automatedSummary.inProgressCount, 1);
  assert.equal(split.automatedSummary.hasUrgent, true);
  assert.equal(split.automatedSummary.topTone, "warn");
  // Batch clear ONLY targets completed needs_review items (never approvals, blocked, interrupted, stopped, or running).
  assert.deepEqual(split.automatedSummary.reviewableCompletedIds, ["sched-new", "watcher-seen"]);

  // When scoped to known bottom-rail rule keys, deleted/orphan automated runs stay visible in primary.
  const scopedSplit = splitTaskRailActiveMatters(partitioned.activeOrdered, {
    collapsedRuleKeys: new Set(["schedule:sched-2", "schedule:sched-5"]),
  });
  assert.deepEqual(scopedSplit.automated.map((m) => m.task.id), ["sched-approval", "sched-new"]);
  assert.ok(scopedSplit.primary.some((m) => m.task.id === "watcher-seen"));
  assert.ok(scopedSplit.primary.some((m) => m.task.id === "sched-blocked"));

  // Per-rule activity follows canonical task status priority and optionally excludes user-promoted matters.
  const allRuleActivity = computeAutomationRuleActivityMap([
    manual,
    promoted,
    schedApproval,
    schedNew,
    watcherSeen,
    schedRunning,
  ]);
  assert.equal(allRuleActivity.get("schedule:sched-2")?.iconKind, "decision");
  assert.equal(allRuleActivity.get("schedule:sched-2")?.tone, "warn");
  assert.equal(allRuleActivity.get("schedule:sched-5")?.iconKind, "unseen_reply");
  assert.equal(allRuleActivity.get("schedule:sched-5")?.tone, "ready");
  assert.equal(allRuleActivity.get("watcher:watch-1")?.iconKind, "seen_pending");
  assert.equal(allRuleActivity.get("watcher:watch-1")?.tone, "purple");
  assert.equal(allRuleActivity.get("schedule:sched-7")?.iconKind, "in_progress");
  assert.equal(allRuleActivity.get("schedule:sched-7")?.tone, "busy");
  assert.equal(allRuleActivity.get("schedule:sched-1")?.iconKind, "unseen_reply");
  assert.ok(
    allRuleActivity.get("schedule:sched-2").priorityRank < allRuleActivity.get("schedule:sched-5").priorityRank
      && allRuleActivity.get("schedule:sched-5").priorityRank < allRuleActivity.get("watcher:watch-1").priorityRank
      && allRuleActivity.get("watcher:watch-1").priorityRank < allRuleActivity.get("schedule:sched-7").priorityRank,
  );
  assert.equal(formatProjectNavStatusSummary(allRuleActivity.get("schedule:sched-2")), "1 项待确认");

  const unpromotedActivity = computeAutomationRuleActivityMap([promoted, schedApproval], { excludePromoted: true });
  assert.equal(unpromotedActivity.has("schedule:sched-1"), false);
  assert.equal(unpromotedActivity.get("schedule:sched-2")?.total, 1);

  // Signal-flow tasks in `等待唤醒中` (activeWakeupWatches) — including promoted ones or signalOrigin-only links — map to blue `in_progress`.
  const wakeupSignalTask = makeMatter("sflow-wakeup", {
    matterPhase: "completed",
    disposition: "needs_action",
    userIntervened: true,
    activeWakeupWatches: [{ watchId: "w-1", label: "等待 GitHub 回复", status: "active" }],
    signalOrigin: { flowId: "flow:keyline:issue-confirm", sourceId: "flow:keyline:issue-confirm", entityKey: "issue:42" },
    task: { status: "completed", updatedAt: 400 },
  });
  const wakeupMap = computeAutomationRuleActivityMap([wakeupSignalTask]);
  assert.equal(wakeupMap.get("signal_flow:flow:keyline:issue-confirm")?.iconKind, "in_progress");
  assert.equal(wakeupMap.get("signal_flow:flow:keyline:issue-confirm")?.tone, "busy");
  assert.equal(wakeupMap.get("signal_flow:flow:keyline:issue-confirm")?.total, 1);
});

test("resolveMatterSidebarStatus distinguishes failed root matters from interrupted ones", () => {
  const failedMatter = makeMatter("m-failed", {
    matterPhase: "interrupted",
    disposition: "needs_action",
    pendingDecisionCount: 0,
    task: { status: "failed", error: "workspace routing discovery timed out" },
  });
  assert.equal(resolveMatterInteractionState(failedMatter), "needs_review");
  const failedStatus = resolveMatterSidebarStatus(failedMatter);
  assert.equal(failedStatus.statusLabel, "执行失败");
  assert.equal(failedStatus.statusTone, "warn");

  const interruptedMatter = makeMatter("m-interrupted", {
    matterPhase: "interrupted",
    disposition: "needs_action",
    pendingDecisionCount: 0,
    task: { status: "interrupted" },
  });
  assert.equal(resolveMatterSidebarStatus(interruptedMatter).statusLabel, "已中断");
});

test("Matters waiting solely on active async subagents (without activeAsyncCommands) resolve backgroundActivity=subagent and never crash PaperclipViews", () => {
  const waitingOnSubagent = makeMatter("matter-async-subagent-only", {
    disposition: "in_progress",
    matterPhase: "running",
    task: { id: "matter-async-subagent-only", status: "completed" },
    activeAsyncCommands: undefined,
    activeAsyncSubagents: [
      {
        jobId: "sub_only_1",
        engine: "codex",
        providerId: "rt:codex",
        providerName: "Codex",
        providerPreset: "codex",
        title: "复核双模子代理",
        readOnly: true,
        status: "running",
        agentId: "agent:dev",
        channelId: "channel:general",
        runId: "run-1",
        taskId: "matter-async-subagent-only",
        rootTaskId: "matter-async-subagent-only",
        startedAt: 1_000,
        timeoutSec: 300,
        stepCount: 4,
        activeLabel: "读取 async-subagent-manager.ts",
        wakeOnComplete: true,
      },
    ],
  });

  assert.equal(resolveMatterInteractionState(waitingOnSubagent, { hasActiveLeadTurn: false }), "in_progress");
  assert.equal(canMarkMatterComplete(resolveMatterInteractionState(waitingOnSubagent)), false);
  assert.equal(resolveMatterInteractionState({
    ...waitingOnSubagent,
    disposition: "needs_action",
    matterPhase: "interrupted",
    task: { ...waitingOnSubagent.task, waitingMeta: { lockedRuntimeTaskId: waitingOnSubagent.task.id, setAt: 2_000 } },
  }), "needs_review");

  const idleBetweenTurns = resolveMatterSidebarStatus(waitingOnSubagent, "执行中", { hasActiveLeadTurn: false });
  assert.equal(idleBetweenTurns.statusTone, "busy");
  assert.equal(idleBetweenTurns.iconKind, "in_progress");
  assert.equal(idleBetweenTurns.backgroundActivity, "subagent");
  assert.equal(idleBetweenTurns.statusLabel, "子代理执行中");
  assert.deepEqual(idleBetweenTurns.railTag, { label: "子代理执行中", tone: "busy" });

  // While the lead turn is still actively running, keep the main phase label.
  const midTurnStatus = resolveMatterSidebarStatus(waitingOnSubagent, "执行中", { hasActiveLeadTurn: true });
  assert.equal(midTurnStatus.backgroundActivity, undefined);
  assert.equal(midTurnStatus.statusLabel, "执行中");

  // Guard PaperclipViews against non-null assertions on activeAsyncCommands.
  const __dir = path.dirname(fileURLToPath(import.meta.url));
  const paperclipSrc = fs.readFileSync(path.resolve(__dir, "../panels/PaperclipViews.tsx"), "utf8");
  assert.doesNotMatch(paperclipSrc, /matter\.activeAsyncCommands!\.filter/);
  assert.match(paperclipSrc, /sidebarStatus\.backgroundActivity === "subagent"/);
});
