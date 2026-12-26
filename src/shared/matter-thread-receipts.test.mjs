import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildMatterThreadModel } from "./matter-thread-order.ts";
import { classifyMatterTimelineItem } from "./matter-thread-presentation.ts";
import { buildMatterAutonomousWorkModel } from "./matter-autonomous-work.ts";
import {
  buildDiffRevisionRanges,
  buildWikiDiffCacheKey,
  buildWikiReceiptIdentityKey,
  createWikiDiffLoader,
  interleaveThreadEntriesAndReceipts,
  isMatchingPendingRollbackConflict,
  isUnsupportedScopedRollbackError,
  mergeWikiUpdateReceipts,
  partitionMatterWikiReceipts,
  summarizeMatterWikiSidebarBadge,
} from "./matter-thread-receipts.ts";
import { matterThreadRows } from "../panels/matter-thread-rows.ts";
import { isCallerRoleAllowedForWorkspaceRpc } from "../../packages/agent/rpc-acl.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");

function makeRev(overrides) {
  const seq = overrides.seq ?? 1;
  const pathStr = overrides.path ?? "wiki/decisions.md";
  return {
    id: `wrev:${seq}`,
    projectId: "proj-keyline",
    seq,
    actorType: "agent",
    actorId: "agent-dev",
    trustLevel: 2,
    matterId: "root-1",
    reason: `Update ${pathStr}`,
    createdAt: 10_000 + seq * 1_000,
    changes: overrides.changes ?? [
      {
        id: `wchg:${seq}`,
        revisionId: `wrev:${seq}`,
        projectId: "proj-keyline",
        seq,
        relativePath: pathStr,
        op: "update",
        fileKind: "markdown",
        linesAdded: overrides.linesAdded ?? 8,
        linesRemoved: overrides.linesRemoved ?? 0,
        byteSize: 1024,
        createdAt: 10_000 + seq * 1_000,
      },
    ],
    ...overrides,
  };
}

function makeAutonomousChainFixture() {
  const matter = {
    task: {
      id: "root-1",
      title: "统一产品余额术语并更新资料库",
      text: "帮我检查并统一全产品余额术语",
      status: "completed",
      taskKind: "matter",
      ownerAgentId: "agent-dev",
      assigneeAgentId: "agent-dev",
      createdAt: 1_000,
      updatedAt: 26_000,
      finishedAt: 5_000,
      result: {
        text: "已启动三仓构建与对比图生成（acmd_116c87ad42）。",
        artifacts: [],
      },
    },
    ownerAgentId: "agent-dev",
    matterPhase: "running",
    disposition: "in_progress",
  };
  const timeline = [
    {
      id: "mail-cmd-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成续跑",
      body: "【Keyline 异步后台命令完成通知】",
      at: 6_000,
      metadata: {
        triggerKind: "async_command_completed",
        triggerLabel: "命令失败 · 退出码 127",
        followupTaskId: "f-2",
        asyncSourceTaskId: "root-1",
        asyncCommandStatus: "failed",
      },
    },
    {
      id: "followup:f-2",
      kind: "followup",
      subKind: "followup_running",
      taskId: "f-2",
      fromAgentId: "agent-dev",
      title: "命令完成续跑",
      body: "已将「全产品禁用算力术语、统一为余额」规范写入项目资料库 `wiki/decisions.md`。",
      // Running turn's `at` advances with latest live event (13:16), AFTER mid-turn wiki write (13:15)!
      at: 26_000,
      metadata: { status: "running", displayAt: 26_000 },
    },
  ];
  const runsByTask = {
    "root-1": {
      runId: "r-1",
      taskId: "root-1",
      status: "completed",
      startedAt: 1_000,
      updatedAt: 5_000,
      finishedAt: 5_000,
      durationMs: 4_000,
      tools: [],
      cliLogCount: 0,
    },
    "f-2": {
      runId: "r-2",
      taskId: "f-2",
      status: "running",
      startedAt: 10_000,
      updatedAt: 26_000,
      durationMs: 16_000,
      tools: [],
      cliLogCount: 0,
    },
  };
  const threadModel = buildMatterThreadModel({
    matter,
    timeline,
    rootRunSummary: runsByTask["root-1"],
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
    rootRunSummary: runsByTask["root-1"],
  });
  return { matter, timeline, runsByTask, threadModel, presentations, autoModel, ctx };
}

test("explicit mid-turn project_wiki_write attaches to its streaming turn without breaking the autonomous chain or inverting order", () => {
  const { matter, runsByTask, threadModel, presentations, autoModel, ctx } = makeAutonomousChainFixture();

  // Mid-turn wiki write at t=20_000 (BEFORE running turn's latest event at t=26_000!)
  const midTurnWrite = makeRev({
    seq: 188,
    actorType: "agent",
    taskId: "f-2",
    runId: "r-2",
    createdAt: 20_000,
    path: "wiki/decisions.md",
    linesAdded: 8,
  });

  const model = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [midTurnWrite],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
    presentationCtx: ctx,
  });

  // Never spliced into streamReceipts
  assert.equal(model.streamReceipts.length, 0);
  // Attached strictly to the owning streaming turn (`followup:f-2`), never above it
  assert.equal(model.inlineByEntryId.has("root-report"), false);
  const f2Receipts = model.inlineByEntryId.get("followup:f-2") ?? [];
  assert.equal(f2Receipts.length, 1);
  assert.equal(f2Receipts[0].lastSeq, 188);
  assert.equal(f2Receipts[0].isLatestWikiGroup, true);
  assert.equal(model.asyncStatus, null);
  assert.equal(model.matterUpdateCount, 1);

  // Verify matterThreadRows keeps the vertical timeline chain unbroken
  const interleaved = interleaveThreadEntriesAndReceipts(threadModel.entries, model.streamReceipts);
  const expandedRows = matterThreadRows(interleaved, presentations, matter.task.id, true, autoModel);
  const stepRows = expandedRows.filter((row) => row.autonomousStep);
  assert.equal(stepRows.length, 2);
  assert.equal(stepRows[0].key, "root-report");
  assert.equal(stepRows[0].autonomousStep.role, "head");
  assert.equal(stepRows[0].autonomousStep.hasNext, true);
  assert.equal(stepRows[1].key, "followup:f-2");
  assert.equal(stepRows[1].autonomousStep.role, "tail");
  assert.equal(stepRows[1].autonomousStep.hasNext, false);
  // Zero receipt rows anywhere in the thread
  assert.equal(expandedRows.some((row) => row.item.kind === "receipt"), false);

  // Collapsed autonomous chain leaks zero receipt rows outside the collapsed tail
  const collapsedRows = matterThreadRows(
    interleaved,
    presentations,
    matter.task.id,
    true,
    autoModel,
    new Set(["f-2"]),
  );
  assert.equal(collapsedRows.some((row) => row.item.kind === "receipt"), false);
  const collapsedTail = collapsedRows.find((row) => row.autonomousStep);
  assert.equal(collapsedTail?.key, "followup:f-2");
  assert.equal(collapsedTail?.autonomousStep?.collapsed, true);
});

test("merges multiple explicit writes in the same turn and hoists multi-round chain writes cleanly", () => {
  const { matter, runsByTask, threadModel, ctx } = makeAutonomousChainFixture();

  const r1Write = makeRev({
    seq: 187,
    actorType: "agent",
    taskId: "root-1",
    runId: "r-1",
    createdAt: 4_000,
    path: "wiki/overview.md",
    linesAdded: 5,
    linesRemoved: 1,
  });
  const f2WriteA = makeRev({
    seq: 188,
    actorType: "agent",
    taskId: "f-2",
    runId: "r-2",
    createdAt: 18_000,
    path: "wiki/decisions.md",
    linesAdded: 8,
    linesRemoved: 0,
  });
  const f2WriteB = makeRev({
    seq: 189,
    actorType: "agent",
    taskId: "f-2",
    runId: "r-2",
    createdAt: 20_000,
    path: "wiki/decisions.md",
    linesAdded: 3,
    linesRemoved: 2,
  });

  const model = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [r1Write, f2WriteA, f2WriteB],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
    presentationCtx: ctx,
  });

  const r1Receipts = model.inlineByEntryId.get("root-report") ?? [];
  const f2Receipts = model.inlineByEntryId.get("followup:f-2") ?? [];
  assert.equal(r1Receipts.length, 1);
  // r1Write touched overview.md while f2 touched decisions.md — each is independently scoped-revertable
  assert.equal(r1Receipts[0].isLatestWikiGroup, true);
  assert.equal(f2Receipts.length, 1);
  assert.equal(f2Receipts[0].isLatestWikiGroup, true);
  assert.equal(f2Receipts[0].revisionCount, 2);
  assert.equal(f2Receipts[0].files.length, 1);
  assert.equal(f2Receipts[0].files[0].added, 11);
  assert.equal(f2Receipts[0].files[0].removed, 2);

  // Hoist across collapsed autonomous chain — most recently updated file headlines first
  const merged = mergeWikiUpdateReceipts([...r1Receipts, ...f2Receipts]);
  assert.ok(merged);
  assert.equal(merged.firstSeq, 187);
  assert.equal(merged.lastSeq, 189);
  assert.equal(merged.revisionCount, 3);
  assert.equal(merged.files.length, 2);
  assert.equal(merged.files[0].path, "wiki/decisions.md");
  assert.equal(merged.files[0].lastSeq, 189);
  assert.equal(merged.isLatestWikiGroup, true);
});

test("routes background curator updates into chronological streamReceipts while keeping sidebar unread status and scoped undo ownership", () => {
  const { matter, runsByTask, threadModel, ctx } = makeAutonomousChainFixture();

  const agentWrite = makeRev({
    seq: 188,
    actorType: "agent",
    taskId: "f-2",
    runId: "r-2",
    createdAt: 20_000,
    path: "wiki/decisions.md",
    linesAdded: 8,
  });
  const curatorWrite = makeRev({
    seq: 189,
    actorType: "curator",
    actorId: "system:project_wiki_curator",
    trustLevel: 1,
    taskId: undefined,
    runId: undefined,
    createdAt: 42_000,
    path: "wiki/overview.md",
    linesAdded: 7,
  });

  // While curating with no revisions yet: right sidebar tracks curating, stream stays clean
  const liveOnly = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
    presentationCtx: ctx,
    wikiCurating: true,
  });
  assert.equal(liveOnly.asyncStatus?.curating, true);
  assert.equal(liveOnly.asyncStatus?.latestReceipt, undefined);
  assert.equal(liveOnly.streamReceipts.length, 0);

  // After curator finishes v189: curator write flows into streamReceipts as a quiet borderless line
  const afterCurate = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [agentWrite, curatorWrite],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
    presentationCtx: ctx,
    wikiCurating: false,
  });

  assert.equal(afterCurate.streamReceipts.length, 1);
  assert.equal(afterCurate.streamReceipts[0].kind, "wiki_update");
  assert.equal(afterCurate.streamReceipts[0].lastSeq, 189);
  assert.equal(afterCurate.streamReceipts[0].isLatestWikiGroup, true);
  // Both revisions touch different files (decisions.md vs overview.md): each receipt is independently scoped-revertable!
  const inlineF2 = afterCurate.inlineByEntryId.get("followup:f-2")?.[0];
  assert.ok(inlineF2);
  assert.equal(inlineF2.isLatestWikiGroup, true);

  assert.ok(afterCurate.asyncStatus);
  assert.equal(afterCurate.asyncStatus.curating, false);
  assert.equal(afterCurate.asyncStatus.latestAsyncSeq, 189);
  assert.equal(afterCurate.asyncStatus.latestReceipt?.kind, "wiki_update");
  assert.equal(afterCurate.asyncStatus.latestReceipt?.isLatestWikiGroup, true);
  assert.equal(afterCurate.matterUpdateCount, 2);

  // When curator modifies the SAME file (decisions.md), undo ownership moves exclusively to v190
  const curatorSameFile = makeRev({
    seq: 190,
    actorType: "curator",
    actorId: "system:project_wiki_curator",
    trustLevel: 1,
    taskId: undefined,
    runId: undefined,
    createdAt: 45_000,
    path: "wiki/decisions.md",
    linesAdded: 4,
  });
  const afterSameFile = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [agentWrite, curatorSameFile],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
    presentationCtx: ctx,
    wikiCurating: false,
  });
  assert.equal(afterSameFile.inlineByEntryId.get("followup:f-2")?.[0]?.isLatestWikiGroup, false);
  assert.equal(afterSameFile.streamReceipts.length, 1);
  assert.equal(afterSameFile.streamReceipts[0].kind, "wiki_update");
  assert.equal(afterSameFile.streamReceipts[0].isLatestWikiGroup, true);
  assert.equal(afterSameFile.asyncStatus?.latestReceipt?.kind, "wiki_update");
  assert.equal(afterSameFile.asyncStatus?.latestReceipt?.isLatestWikiGroup, true);

  // Sidebar badge & unread watermark (single source of truth via presentation)
  const badgeBeforeDismiss = summarizeMatterWikiSidebarBadge({
    revisions: [agentWrite, curatorWrite],
    presentation: afterCurate,
    dismissedAsyncSeq: 0,
  });
  assert.equal(badgeBeforeDismiss.matterUpdateCount, 2);
  assert.equal(badgeBeforeDismiss.hasUnreadAsyncUpdate, true);

  const badgeAfterDismiss = summarizeMatterWikiSidebarBadge({
    revisions: [agentWrite, curatorWrite],
    presentation: afterCurate,
    dismissedAsyncSeq: 189,
  });
  assert.equal(badgeAfterDismiss.matterUpdateCount, 2);
  assert.equal(badgeAfterDismiss.hasUnreadAsyncUpdate, false);
});

test("mid-chain and mid-turn async wiki receipts stay out of autonomous vertical rails and Q&A pairs", () => {
  const { matter, runsByTask, threadModel, presentations, autoModel, ctx } = makeAutonomousChainFixture();

  // Curator finishes at t=10_200, right between autonomous head (t=5_000) and tail (t=26_000)
  const midChainCurator = makeRev({
    seq: 189,
    actorType: "curator",
    actorId: "system:project_wiki_curator",
    trustLevel: 1,
    taskId: undefined,
    runId: undefined,
    createdAt: 10_200,
    path: "wiki/experiment-workflow.md",
    linesAdded: 2,
  });

  const model = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [midChainCurator],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
    presentationCtx: ctx,
  });

  assert.equal(model.streamReceipts.length, 1);
  const interleaved = interleaveThreadEntriesAndReceipts(threadModel.entries, model.streamReceipts);

  // Expanded autonomous chain: head -> tail rail MUST stay unbroken, receipt sits cleanly right AFTER tail
  const expandedRows = matterThreadRows(interleaved, presentations, matter.task.id, true, autoModel);
  const keysExpanded = expandedRows.map((r) => r.key);
  assert.deepEqual(keysExpanded, ["root-1", "root-report", "followup:f-2", "receipt:wiki-async:189-189"]);
  assert.equal(expandedRows[1].autonomousStep?.hasNext, true);
  assert.equal(expandedRows[2].autonomousStep?.hasNext, false);
  assert.equal(expandedRows[3].estimate, 28);

  // Collapsed autonomous chain: receipt MUST NOT leak before collapsed tail; sits right AFTER tail
  const collapsedRows = matterThreadRows(
    interleaved,
    presentations,
    matter.task.id,
    true,
    autoModel,
    new Set(["f-2"]),
  );
  assert.deepEqual(
    collapsedRows.map((r) => r.key),
    ["root-1", "followup:f-2", "receipt:wiki-async:189-189"],
  );
  assert.equal(collapsedRows[1].autonomousStep?.collapsed, true);

  // User prompt -> curator finishes mid-flight -> assistant reply: receipt defers after assistant reply
  const qaTimeline = [
    {
      id: "mail-u2",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "用户消息",
      body: "继续检查下一步",
      at: 6_000,
      metadata: { followupTaskId: "f-qa" },
    },
    {
      id: "followup:f-qa",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-qa",
      fromAgentId: "agent-dev",
      title: "回复",
      body: "已检查完毕。",
      at: 18_000,
      metadata: { status: "completed", displayAt: 18_000 },
    },
  ];
  const qaRuns = {
    "root-1": runsByTask["root-1"],
    "f-qa": { runId: "r-qa", taskId: "f-qa", status: "completed", startedAt: 6_100, updatedAt: 18_000, finishedAt: 18_000, durationMs: 11_900, tools: [], cliLogCount: 0 },
  };
  const qaThread = buildMatterThreadModel({ matter, timeline: qaTimeline, rootRunSummary: qaRuns["root-1"], runsByTask: qaRuns, includeRoot: true });
  const qaCtx = { rootTaskId: matter.task.id, matterTitle: matter.task.title, timeline: qaTimeline };
  const qaPres = new Map();
  for (const e of qaThread.entries) {
    if (e.kind === "timeline") qaPres.set(e.item.id, classifyMatterTimelineItem(e.item, qaCtx));
  }
  const qaModel = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [midChainCurator],
    executedActions: [],
    entries: qaThread.entries,
    rootTaskId: matter.task.id,
    rootRunId: qaRuns["root-1"].runId,
    runsByTask: qaRuns,
    presentationCtx: qaCtx,
  });
  const qaRows = matterThreadRows(
    interleaveThreadEntriesAndReceipts(qaThread.entries, qaModel.streamReceipts),
    qaPres,
    matter.task.id,
    true,
  );
  assert.deepEqual(
    qaRows.map((r) => r.key),
    ["root-1", "root-report", "mail-u2", "followup:f-qa", "receipt:wiki-async:189-189"],
  );

  // Pagination window predicate excludes out-of-window async curator writes
  const windowedModel = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [midChainCurator],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
    presentationCtx: ctx,
    actionWindowPredicate: (at) => at >= 20_000,
  });
  assert.equal(windowedModel.streamReceipts.length, 0);
});

test("async stream grouping respects Track 1 writes, intervening turns, pagination/gap regions, initial prompt pairing, and unrelated rollbacks", () => {
  const { matter, runsByTask } = makeAutonomousChainFixture();
  const multiTurnTimeline = [
    {
      id: "mail-u2",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "用户追问",
      body: "请再更新 decisions",
      at: 30_000,
      metadata: { followupTaskId: "f-2" },
    },
    {
      id: "followup:f-2",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-2",
      fromAgentId: "agent-dev",
      title: "回复",
      body: "已更新 decisions。",
      at: 50_000,
      metadata: { status: "completed", displayAt: 50_000 },
    },
  ];
  const runs = {
    "root-1": runsByTask["root-1"],
    "f-2": { runId: "r-2", taskId: "f-2", status: "completed", startedAt: 31_000, updatedAt: 50_000, finishedAt: 50_000, durationMs: 19_000, tools: [], cliLogCount: 0 },
  };
  const threadModel = buildMatterThreadModel({ matter, timeline: multiTurnTimeline, rootRunSummary: runs["root-1"], runsByTask: runs, includeRoot: true });
  const ctx = { rootTaskId: matter.task.id, matterTitle: matter.task.title, timeline: multiTurnTimeline };
  const pres = new Map();
  for (const e of threadModel.entries) {
    if (e.kind === "timeline") pres.set(e.item.id, classifyMatterTimelineItem(e.item, ctx));
  }

  // 1) v10 curator (15s) -> v11 Track 1 agent (45s) -> v12 curator (60s), all on wiki/decisions.md within 120s:
  // MUST NOT merge [10, 12] across v11 / Turn 2; v12 keeps Revert button, v10 stays after Turn 1!
  const v10Curator = makeRev({ seq: 10, actorType: "curator", taskId: undefined, runId: undefined, createdAt: 15_000, path: "wiki/decisions.md" });
  const v11Agent = makeRev({ seq: 11, actorType: "agent", taskId: "f-2", runId: "r-2", createdAt: 45_000, path: "wiki/decisions.md" });
  const v12Curator = makeRev({ seq: 12, actorType: "curator", taskId: undefined, runId: undefined, createdAt: 60_000, path: "wiki/decisions.md" });

  const splitModel = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [v10Curator, v11Agent, v12Curator],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runs["root-1"].runId,
    runsByTask: runs,
    presentationCtx: ctx,
  });
  assert.equal(splitModel.streamReceipts.length, 2);
  assert.equal(splitModel.streamReceipts[0].lastSeq, 10);
  assert.equal(splitModel.streamReceipts[0].isLatestWikiGroup, false);
  assert.equal(splitModel.streamReceipts[1].lastSeq, 12);
  assert.equal(splitModel.streamReceipts[1].isLatestWikiGroup, true);
  assert.equal(splitModel.inlineByEntryId.get("followup:f-2")?.[0]?.isLatestWikiGroup, false);

  const rows = matterThreadRows(
    interleaveThreadEntriesAndReceipts(threadModel.entries, splitModel.streamReceipts),
    pres,
    matter.task.id,
    true,
  );
  assert.deepEqual(
    rows.map((r) => r.key),
    ["root-1", "root-report", "receipt:wiki-async:10-10", "mail-u2", "followup:f-2", "receipt:wiki-async:12-12"],
  );

  // 2) Pagination/gap boundary MUST NOT merge unloaded/gap revisions with loaded revisions
  const preGap = makeRev({ seq: 20, actorType: "curator", taskId: undefined, runId: undefined, createdAt: 95_000, path: "wiki/a.md" });
  const inGap = makeRev({ seq: 21, actorType: "curator", taskId: undefined, runId: undefined, createdAt: 110_000, path: "wiki/a.md" });
  const postGap = makeRev({ seq: 22, actorType: "curator", taskId: undefined, runId: undefined, createdAt: 130_000, path: "wiki/a.md" });
  const gapModel = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [preGap, inGap, postGap],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runs["root-1"].runId,
    runsByTask: runs,
    presentationCtx: ctx,
    hasUnloadedHistory: true,
    gap: { since: 100_000, until: 125_000 },
    actionWindowPredicate: (at) => at < 100_000 || at >= 125_000,
  });
  assert.deepEqual(
    gapModel.streamReceipts.map((r) => r.lastSeq),
    [20, 22],
  );
  assert.deepEqual(gapModel.streamReceipts[1].revisions.map((r) => r.seq), [22]);

  // 3) Opening root prompt (`includeRoot: true`) defers mid-root receipts until after root-report,
  // and mixed wiki_update + staged_action preserve relative chronological order after user_bubble.
  const midRootCurator = makeRev({ seq: 30, actorType: "curator", taskId: undefined, runId: undefined, createdAt: 3_000, path: "wiki/init.md" });
  const midTurnWiki = makeRev({ seq: 31, actorType: "curator", taskId: undefined, runId: undefined, createdAt: 35_000, path: "wiki/mid.md" });
  const midTurnAction = {
    id: "sa-mid",
    orgId: "org-1",
    matterId: "root-1",
    actionType: "create_workspace_pr",
    title: "PR #99",
    status: "executed",
    params: {},
    createdAt: 40_000,
    updatedAt: 40_000,
    executedAt: 40_000,
  };
  const orderModel = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [midRootCurator, midTurnWiki],
    executedActions: [midTurnAction],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runs["root-1"].runId,
    runsByTask: runs,
    presentationCtx: ctx,
  });
  const orderedRows = matterThreadRows(
    interleaveThreadEntriesAndReceipts(threadModel.entries, orderModel.streamReceipts),
    pres,
    matter.task.id,
    true,
  );
  assert.deepEqual(
    orderedRows.map((r) => r.key),
    ["root-1", "root-report", "receipt:wiki-async:30-30", "mail-u2", "followup:f-2", "receipt:wiki-async:31-31", "receipt:action:sa-mid"],
  );

  // 4) Unrelated rollback of wiki/b.md does NOT clear unread badge for active curator wiki/a.md
  const unreadA = makeRev({ seq: 40, actorType: "curator", taskId: undefined, runId: undefined, createdAt: 15_000, path: "wiki/a.md" });
  const agentB = makeRev({ seq: 41, actorType: "agent", taskId: "f-2", runId: "r-2", createdAt: 45_000, path: "wiki/b.md" });
  const rollbackB = makeRev({
    seq: 42,
    actorType: "rollback",
    taskId: undefined,
    runId: undefined,
    rollbackOfSeq: 41,
    reason: "撤销任务 root-1 的资料库修订（v41）",
    createdAt: 55_000,
    path: "wiki/b.md",
    linesAdded: 0,
    linesRemoved: 8,
  });
  const unrelatedRbModel = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [unreadA, agentB, rollbackB],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runs["root-1"].runId,
    runsByTask: runs,
    presentationCtx: ctx,
  });
  assert.equal(
    summarizeMatterWikiSidebarBadge({ revisions: [unreadA, agentB, rollbackB], presentation: unrelatedRbModel, dismissedAsyncSeq: 0 }).hasUnreadAsyncUpdate,
    true,
  );
  assert.equal(
    summarizeMatterWikiSidebarBadge({ revisions: [unreadA, agentB, rollbackB], dismissedAsyncSeq: 0 }).hasUnreadAsyncUpdate,
    true,
  );
  assert.equal(
    summarizeMatterWikiSidebarBadge({ revisions: [unreadA, agentB, rollbackB], presentation: unrelatedRbModel, dismissedAsyncSeq: 42 }).hasUnreadAsyncUpdate,
    false,
  );
});

test("rollback clears undoable flags across both inline and async surfaces and resets sidebar badge", () => {
  const { matter, runsByTask, threadModel, ctx } = makeAutonomousChainFixture();
  const agentWrite = makeRev({ seq: 188, actorType: "agent", taskId: "f-2", runId: "r-2", createdAt: 20_000 });
  const rollbackRev = makeRev({
    seq: 189,
    actorType: "rollback",
    trustLevel: 3,
    rollbackOfSeq: 187,
    taskId: undefined,
    runId: undefined,
    createdAt: 30_000,
    path: "wiki/decisions.md",
    linesAdded: 0,
    linesRemoved: 8,
  });

  const model = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [agentWrite, rollbackRev],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
    presentationCtx: ctx,
  });

  assert.equal(model.inlineByEntryId.get("followup:f-2")?.[0]?.isLatestWikiGroup, false);
  assert.equal(model.streamReceipts.length, 1);
  assert.equal(model.streamReceipts[0].kind, "wiki_rollback");
  assert.equal(model.asyncStatus?.latestReceipt?.kind, "wiki_rollback");
  assert.equal(model.asyncStatus?.latestAsyncSeq, 189);
  assert.equal(model.matterUpdateCount, 0);

  const badge = summarizeMatterWikiSidebarBadge({ revisions: [agentWrite, rollbackRev] });
  assert.equal(badge.matterUpdateCount, 0);
  assert.equal(badge.hasUnreadAsyncUpdate, false);
});

test("pagination safety keeps older unloaded turn writes out of asyncStatus while keeping non-wiki staged actions in stream", () => {
  const { matter, runsByTask, threadModel, ctx } = makeAutonomousChainFixture();

  const olderTurnWrite = makeRev({
    seq: 150,
    actorType: "agent",
    taskId: "old-task",
    runId: "old-run",
    createdAt: 500, // strictly earlier than earliest loaded entry (root-report at 5_000)
    path: "wiki/runbook.md",
  });

  const wikiStagedAction = {
    id: "sa-wiki",
    orgId: "org-1",
    matterId: "root-1",
    actionType: "project_wiki_write",
    title: "写入资料库",
    status: "executed",
    params: {},
    createdAt: 21_000,
    updatedAt: 21_000,
    executedAt: 21_000,
  };
  const prStagedAction = {
    id: "sa-pr",
    orgId: "org-1",
    matterId: "root-1",
    actionType: "create_workspace_pr",
    title: "创建 PR #42",
    status: "executed",
    params: {},
    createdAt: 22_000,
    updatedAt: 22_000,
    executedAt: 22_000,
  };

  const model = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [olderTurnWrite],
    executedActions: [wikiStagedAction, prStagedAction],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
    presentationCtx: ctx,
    hasUnloadedHistory: true,
  });

  // Unloaded earlier page's explicit agent write does NOT pop into async dock
  assert.equal(model.asyncStatus, null);
  assert.equal(model.matterUpdateCount, 1);

  // Non-wiki staged action remains in streamReceipts; wiki staged action is deduped
  assert.equal(model.streamReceipts.length, 1);
  assert.equal(model.streamReceipts[0].kind, "staged_action");
  assert.equal(model.streamReceipts[0].action.id, "sa-pr");
});

test("pagination gap skips unloaded middle-range explicit writes and keeps sidebar unread dot in sync", () => {
  const { matter, runsByTask, threadModel, ctx } = makeAutonomousChainFixture();

  const middleGapWrite = makeRev({
    seq: 175,
    actorType: "agent",
    taskId: "gap-task",
    runId: "gap-run",
    createdAt: 15_000, // strictly inside [10_000, 20_000) gap, AFTER earliestLoadedEntryAt (5_000)
    path: "wiki/runbook.md",
  });

  const model = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [middleGapWrite],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
    presentationCtx: ctx,
    hasUnloadedHistory: true,
    gap: { since: 10_000, until: 20_000 },
  });

  assert.equal(model.asyncStatus, null);
  assert.equal(model.inlineByEntryId.size, 0);
  const badge = summarizeMatterWikiSidebarBadge({
    revisions: [middleGapWrite],
    presentation: model,
    dismissedAsyncSeq: 0,
  });
  assert.equal(badge.hasUnreadAsyncUpdate, false);
  assert.equal(badge.matterUpdateCount, 1);
});

test("superseded system_notice followups never swallow explicit agent writes", () => {
  const { matter, runsByTask } = makeAutonomousChainFixture();
  const supersededTimeline = [
    {
      id: "followup:f-silent",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-silent",
      fromAgentId: "agent-dev",
      title: "跟进响应",
      body: "中间衔接输出",
      at: 8_000,
      metadata: { status: "completed", displayAt: 8_000 },
    },
    {
      id: "mail:cont-silent",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: matter.task.id,
      title: "自动衔接",
      body: "【自动衔接下一步：继续复核】",
      at: 8_100,
      metadata: {
        triggerKind: "silent_continuity_advance",
        silentContinuity: true,
        supersededTaskId: "f-silent",
        nextStepLabel: "继续复核",
        triggerLabel: "已完成上一步，继续复核",
        followupTaskId: "f-final",
      },
    },
  ];
  const ctx = { rootTaskId: matter.task.id, matterTitle: matter.task.title, timeline: supersededTimeline };
  const threadModel = buildMatterThreadModel({
    matter,
    timeline: supersededTimeline,
    rootRunSummary: runsByTask["root-1"],
    runsByTask: {
      ...runsByTask,
      "f-silent": { runId: "r-silent", taskId: "f-silent", status: "completed", startedAt: 7_000, updatedAt: 8_000, finishedAt: 8_000, durationMs: 1_000, tools: [], cliLogCount: 0 },
    },
    includeRoot: true,
  });
  assert.equal(classifyMatterTimelineItem(supersededTimeline[0], ctx).kind, "system_notice");

  const writeOnSilentTurn = makeRev({
    seq: 186,
    actorType: "agent",
    taskId: "f-silent",
    runId: "r-silent",
    createdAt: 7_500,
    path: "wiki/decisions.md",
  });
  const model = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [writeOnSilentTurn],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask: {
      ...runsByTask,
      "f-silent": { runId: "r-silent", taskId: "f-silent", status: "completed", startedAt: 7_000, updatedAt: 8_000, finishedAt: 8_000, durationMs: 1_000, tools: [], cliLogCount: 0 },
    },
    presentationCtx: ctx,
  });

  // Not bound to the system_notice row; surfaces safely in asyncStatus instead of vanishing
  assert.equal(model.inlineByEntryId.has("followup:f-silent"), false);
  assert.equal(model.asyncStatus?.latestReceipt?.kind, "wiki_update");
  assert.equal(model.asyncStatus?.latestAsyncSeq, 186);
});

test("buildDiffRevisionRanges splits disjoint revisions to avoid leaking foreign edits, and rollback identity guards cross-matter conflicts", () => {
  assert.deepEqual(buildDiffRevisionRanges([188, 189]), [
    { fromRevision: 187, toRevision: 189, firstSeq: 188, lastSeq: 189 },
  ]);
  assert.deepEqual(buildDiffRevisionRanges([187, 189, 190]), [
    { fromRevision: 186, toRevision: 187, firstSeq: 187, lastSeq: 187 },
    { fromRevision: 188, toRevision: 190, firstSeq: 189, lastSeq: 190 },
  ]);

  const conflictFromMatterA = {
    projectId: "proj-1",
    matterId: "matter-A",
    receiptId: "receipt:wiki-async:189-189",
    seqs: [189],
    conflicts: [{ relativePath: "wiki/decisions.md", matterLastSeq: 189, currentSeq: 191 }],
  };
  assert.equal(
    isMatchingPendingRollbackConflict(conflictFromMatterA, {
      projectId: "proj-1",
      matterId: "matter-A",
      receiptId: "receipt:wiki-async:189-189",
      seqs: [189],
    }),
    true,
  );
  // Switching to Matter B or another project invalidates Matter A's pending force conflict
  assert.equal(
    isMatchingPendingRollbackConflict(conflictFromMatterA, {
      projectId: "proj-1",
      matterId: "matter-B",
      receiptId: "receipt:wiki-async:189-189",
      seqs: [189],
    }),
    false,
  );
  assert.equal(
    isMatchingPendingRollbackConflict(conflictFromMatterA, {
      projectId: "proj-2",
      matterId: "matter-A",
      receiptId: "receipt:wiki-async:189-189",
      seqs: [189],
    }),
    false,
  );
  assert.notEqual(
    buildWikiReceiptIdentityKey({ projectId: "proj-1", matterId: "matter-A", receiptId: "r1", seqs: [188] }),
    buildWikiReceiptIdentityKey({ projectId: "proj-1", matterId: "matter-B", receiptId: "r1", seqs: [188] }),
  );
});

test("partial rollback of a later revision on the same file keeps earlier active count, and collapsed chain merge evaluates merged revertability", () => {
  const { matter, timeline, runsByTask } = makeAutonomousChainFixture();
  const threadModel = buildMatterThreadModel({
    matter,
    timeline,
    rootRunSummary: runsByTask["root-1"],
    runsByTask,
    includeRoot: true,
  });

  // 1) Round 1 (root-1) writes decisions.md at v3 (H0->H1), Round 2 (f-2) writes decisions.md at v5 (H1->H2).
  // Before any rollback, Round 1 alone is not latest (v3 != v5), Round 2 is latest (v5 == v5).
  // Collapsing the chain merges [v3, v5] — the merged receipt MUST remain revertable!
  const revV3 = makeRev({
    seq: 3,
    actorType: "agent",
    taskId: "root-1",
    runId: "r-1",
    createdAt: 4_500,
    changes: [{
      id: "wchg:3",
      revisionId: "wrev:3",
      projectId: "proj-keyline",
      seq: 3,
      relativePath: "wiki/decisions.md",
      op: "update",
      fileKind: "markdown",
      prevBlobHash: "hash-0",
      nextBlobHash: "hash-1",
      linesAdded: 4,
      linesRemoved: 0,
      byteSize: 512,
      affectedHeadings: [],
      createdAt: 4_500,
    }],
  });
  const revV5 = makeRev({
    seq: 5,
    actorType: "agent",
    taskId: "f-2",
    runId: "r-2",
    createdAt: 16_500,
    changes: [{
      id: "wchg:5",
      revisionId: "wrev:5",
      projectId: "proj-keyline",
      seq: 5,
      relativePath: "wiki/decisions.md",
      op: "update",
      fileKind: "markdown",
      prevBlobHash: "hash-1",
      nextBlobHash: "hash-2",
      linesAdded: 6,
      linesRemoved: 0,
      byteSize: 768,
      affectedHeadings: [],
      createdAt: 16_500,
    }],
  });

  const beforeRollback = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [revV3, revV5],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
  });
  const r1 = beforeRollback.inlineByEntryId.get("root-report")?.[0];
  const r2 = beforeRollback.inlineByEntryId.get("followup:f-2")?.[0];
  assert.ok(r1 && r2);
  assert.equal(r1.isLatestWikiGroup, false);
  assert.equal(r2.isLatestWikiGroup, true);

  // Collapsed autonomous chain merge MUST preserve revertability for the combined [v3, v5] set
  const mergedWithMap = mergeWikiUpdateReceipts(
    [r1, r2],
    beforeRollback.latestSeqByPath,
    beforeRollback.matterSeqsByPath,
  );
  assert.equal(mergedWithMap?.isLatestWikiGroup, true);
  const mergedFallback = mergeWikiUpdateReceipts([r1, r2]);
  assert.equal(mergedFallback?.isLatestWikiGroup, true);

  // If a curator wrote v4 to wiki/decisions.md in between v3 and v5, merged [v3, v5] is NOT cleanly revertable
  const revCuratorV4 = makeRev({
    seq: 4,
    actorType: "curator",
    createdAt: 10_200,
    changes: [{
      id: "wchg:4",
      revisionId: "wrev:4",
      projectId: "proj-keyline",
      seq: 4,
      relativePath: "wiki/decisions.md",
      op: "update",
      fileKind: "markdown",
      prevBlobHash: "hash-1",
      nextBlobHash: "hash-1b",
      linesAdded: 2,
      linesRemoved: 0,
      byteSize: 600,
      affectedHeadings: [],
      createdAt: 10_200,
    }],
  });
  const withIntervening = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [revV3, revCuratorV4, revV5],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
  });
  const mergedIntervening = mergeWikiUpdateReceipts(
    [
      withIntervening.inlineByEntryId.get("root-report")[0],
      withIntervening.inlineByEntryId.get("followup:f-2")[0],
    ],
    withIntervening.latestSeqByPath,
    withIntervening.matterSeqsByPath,
  );
  assert.equal(mergedIntervening?.isLatestWikiGroup, false);

  // 2) Reverting ONLY v5 (restoring H2 -> H1) keeps v3 active -> sidebar matterUpdateCount MUST remain 1 (not 0)
  const revRollbackV5Only = makeRev({
    seq: 6,
    actorType: "rollback",
    rollbackOfSeq: 5,
    reason: "撤销任务 root-1 的资料库修订（v5）",
    createdAt: 17_500,
    changes: [{
      id: "wchg:6",
      revisionId: "wrev:6",
      projectId: "proj-keyline",
      seq: 6,
      relativePath: "wiki/decisions.md",
      op: "update",
      fileKind: "markdown",
      prevBlobHash: "hash-2",
      nextBlobHash: "hash-1",
      linesAdded: 0,
      linesRemoved: 6,
      byteSize: 512,
      affectedHeadings: [],
      createdAt: 17_500,
    }],
  });
  const afterPartialRollback = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: [revV3, revV5, revRollbackV5Only],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
  });
  assert.equal(afterPartialRollback.matterUpdateCount, 1);
  assert.equal(afterPartialRollback.latestMatterSeq, 3);
  assert.equal(
    summarizeMatterWikiSidebarBadge({ revisions: [revV3, revV5, revRollbackV5Only], presentation: afterPartialRollback }).matterUpdateCount,
    1,
  );
  assert.equal(
    summarizeMatterWikiSidebarBadge({ revisions: [revV3, revV5, revRollbackV5Only] }).matterUpdateCount,
    1,
  );
});

test("createWikiDiffLoader completes delayed RPCs after loading state updates without cancelling or getting stuck", async () => {
  const pendingResolvers = [];
  const fetchCalls = [];
  const stateByKey = new Map();

  const fileA = { path: "wiki/decisions.md", firstSeq: 187, lastSeq: 190, seqs: [187, 189, 190], added: 10, removed: 1 };
  const fileB = { path: "wiki/runbook.md", firstSeq: 191, lastSeq: 191, seqs: [191], added: 4, removed: 0 };

  let loader;
  loader = createWikiDiffLoader({
    fetchRange: (params) => {
      fetchCalls.push(params);
      return new Promise((resolve) => {
        pendingResolvers.push({ params, resolve });
      });
    },
    onStateChange: (key, next) => {
      stateByKey.set(key, next);
      // Simulate a React re-render triggered by `setState({ loading: true })`:
      // calling ensureLoaded again while loading must NOT cancel or re-fire RPCs.
      if (next.loading && key.includes("wiki/decisions.md")) {
        loader.ensureLoaded({ projectId: "proj-1", file: fileA });
      }
    },
  });

  const keyA = loader.ensureLoaded({ projectId: "proj-1", file: fileA });
  assert.equal(keyA, buildWikiDiffCacheKey("proj-1", "wiki/decisions.md", buildDiffRevisionRanges([187, 189, 190])));
  assert.equal(stateByKey.get(keyA)?.loading, true);
  // Disjoint [187, 189, 190] fires exactly 2 range fetches (not 4 from re-render)
  assert.equal(fetchCalls.length, 2);

  // Switch to fileB while fileA is still in flight, then switch back to fileA
  const keyB = loader.ensureLoaded({ projectId: "proj-1", file: fileB });
  assert.equal(fetchCalls.length, 3);
  loader.ensureLoaded({ projectId: "proj-1", file: fileA });
  assert.equal(fetchCalls.length, 3);

  // Resolve delayed RPCs out of order (fileB first, then fileA's two disjoint segments)
  pendingResolvers[2].resolve({ unified: "@@ -1 +1 @@\n+runbook" });
  pendingResolvers[1].resolve({ unified: "@@ -1 +1 @@\n+seg2" });
  pendingResolvers[0].resolve({ unified: "@@ -1 +1 @@\n+seg1" });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(stateByKey.get(keyA)?.loading, false);
  assert.deepEqual(stateByKey.get(keyA)?.segments, [
    { label: "v187", unified: "@@ -1 +1 @@\n+seg1" },
    { label: "v189 → v190", unified: "@@ -1 +1 @@\n+seg2" },
  ]);
  assert.equal(stateByKey.get(keyB)?.loading, false);
  assert.deepEqual(stateByKey.get(keyB)?.segments, [
    { label: "v191", unified: "@@ -1 +1 @@\n+runbook" },
  ]);

  // Dispose ignores late resolutions after unmount
  const fileC = { path: "wiki/late.md", firstSeq: 192, lastSeq: 192, seqs: [192], added: 1, removed: 0 };
  const keyC = loader.ensureLoaded({ projectId: "proj-1", file: fileC });
  assert.equal(stateByKey.get(keyC)?.loading, true);
  loader.dispose();
  pendingResolvers[3].resolve({ unified: "@@ -1 +1 @@\n+late" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stateByKey.get(keyC)?.loading, true);
});

test("whole-matter rollback after repeated content cycle (A -> B -> A -> C) zeroes badge count, and old-desktop error matcher catches real engine errors", () => {
  const { matter, timeline, runsByTask } = makeAutonomousChainFixture();
  const threadModel = buildMatterThreadModel({
    matter,
    timeline,
    rootRunSummary: runsByTask["root-1"],
    runsByTask,
    includeRoot: true,
  });

  // Same doc transitions A -> B (v2) -> A (v3) -> C (v4), then unscoped whole-matter rollback (v5: C -> A)
  const makeCycleRev = (seq, prevBlobHash, nextBlobHash, extra = {}) => makeRev({
    seq,
    actorType: "agent",
    taskId: "root-1",
    runId: "r-1",
    createdAt: 2_000 + seq * 500,
    changes: [{
      id: `wchg:${seq}`,
      revisionId: `wrev:${seq}`,
      projectId: "proj-keyline",
      seq,
      relativePath: "wiki/decisions.md",
      op: "update",
      fileKind: "markdown",
      prevBlobHash,
      nextBlobHash,
      linesAdded: 2,
      linesRemoved: 1,
      byteSize: 512,
      affectedHeadings: [],
      createdAt: 2_000 + seq * 500,
    }],
    ...extra,
  });

  const v2 = makeCycleRev(2, "hash-A", "hash-B");
  const v3 = makeCycleRev(3, "hash-B", "hash-A");
  const v4 = makeCycleRev(4, "hash-A", "hash-C");
  const v5WholeRollback = makeCycleRev(5, "hash-C", "hash-A", {
    actorType: "rollback",
    taskId: undefined,
    runId: undefined,
    rollbackOfSeq: 4,
    reason: "撤销任务 root-1 对项目资料库的改动",
  });

  const wholeRevs = [v2, v3, v4, v5WholeRollback];
  const afterWhole = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: wholeRevs,
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
  });
  assert.equal(afterWhole.matterUpdateCount, 0);
  assert.equal(summarizeMatterWikiSidebarBadge({ revisions: wholeRevs, presentation: afterWhole }).matterUpdateCount, 0);
  assert.equal(summarizeMatterWikiSidebarBadge({ revisions: wholeRevs }).matterUpdateCount, 0);

  // Scoped rollback of ONLY v4 leaves v2 and v3 active (count = 2)
  const v5ScopedRollback = makeCycleRev(5, "hash-C", "hash-A", {
    actorType: "rollback",
    taskId: undefined,
    runId: undefined,
    rollbackOfSeq: 4,
    reason: "撤销任务 root-1 的资料库修订（v4）",
  });
  const scopedRevs = [v2, v3, v4, v5ScopedRollback];
  const afterScoped = partitionMatterWikiReceipts({
    projectId: "proj-keyline",
    revisions: scopedRevs,
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: runsByTask["root-1"].runId,
    runsByTask,
  });
  assert.equal(afterScoped.matterUpdateCount, 2);
  assert.equal(summarizeMatterWikiSidebarBadge({ revisions: scopedRevs }).matterUpdateCount, 2);

  // Real old-engine error messages must trigger the desktop upgrade hint
  assert.equal(isUnsupportedScopedRollbackError(new Error("未知的 Agent 请求。")), true);
  assert.equal(isUnsupportedScopedRollbackError(new Error("无法远程执行此操作。")), true);
  assert.equal(isUnsupportedScopedRollbackError("Unknown method: project_wiki_rollback_revisions"), true);
  assert.equal(isUnsupportedScopedRollbackError(new Error("文档读取失败：ENOENT")), false);
});

test("MatterXrayView, AutonomousWorkGroupRow, HistoryDrawer, WSS relay, RPC allowlists, and CSS wire all hardening contracts", () => {
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const autoSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AutonomousWorkGroupRow.tsx"), "utf8");
  const extSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ConversationWikiExtension.tsx"), "utf8");
  const receiptSrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterThreadReceiptRow.tsx"), "utf8");
  const drawerSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ProjectWikiHistoryDrawer.tsx"), "utf8");
  const winSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const cssSrc = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-workbench-and-rail.css"), "utf8");
  const shareCssSrc = fs.readFileSync(path.join(repoRoot, "src/panels/conversation-share-select.css"), "utf8");
  const engineSrc = fs.readFileSync(path.join(repoRoot, "packages/agent/engine.ts"), "utf8");
  const remoteWsSrc = fs.readFileSync(path.join(repoRoot, "packages/agent/remote-workspace.ts"), "utf8");

  assert.match(xraySrc, /matterProject\?\.wikiRevision/);
  assert.match(xraySrc, /matterProject\?\.wikiCurating/);
  assert.match(xraySrc, /partitionMatterWikiReceipts\(/);
  assert.doesNotMatch(xraySrc, /<MatterWikiStatusDock/);
  assert.match(xraySrc, /<MatterThreadReceiptRow[\s\S]*?compact=\{isCompactThread \|\| embedded\}[\s\S]*?disabledActions=\{shareSelectMode\}/);
  assert.match(xraySrc, /taskSidebar\.open \|\| taskSidebar\.activeExtensionId !== "wiki"/);
  assert.match(xraySrc, /wikiCompact=\{isCompactThread \|\| embedded\}/);
  assert.match(xraySrc, /wikiActionsDisabled=\{shareSelectMode\}/);
  assert.match(xraySrc, /wikiLatestSeqByPath=\{wikiPresentation\.latestSeqByPath\}/);
  assert.match(xraySrc, /wikiMatterSeqsByPath=\{wikiPresentation\.matterSeqsByPath\}/);
  assert.match(xraySrc, /`\$\{matterProjectId\}:\$\{matterId\}`/);
  assert.match(xraySrc, /entryWikiReceiptsById=\{wikiPresentation\.inlineByEntryId\}/);
  assert.match(xraySrc, /matterWikiUpdateCount:\s*wikiSidebarSummary\.matterUpdateCount/);
  assert.match(xraySrc, /hasUnreadAsyncWikiUpdate:\s*wikiSidebarSummary\.hasUnreadAsyncUpdate/);

  assert.match(autoSrc, /<InlineTurnWikiReceipts/);
  assert.match(autoSrc, /compact=\{wikiCompact\}/);
  assert.match(autoSrc, /mergeWikiUpdateReceipts\(collected, wikiLatestSeqByPath, wikiMatterSeqsByPath\)/);
  assert.match(extSrc, /hasUnreadAsyncWikiUpdate/);
  assert.match(extSrc, /matterWikiUpdateCount/);

  // Dedicated RPC for scoped rollback (prevents old desktop from downgrading to whole-matter rollback)
  assert.match(receiptSrc, /method:\s*"project_wiki_rollback_revisions"/);
  assert.doesNotMatch(receiptSrc, /method:\s*"project_wiki_rollback_matter"/);
  assert.doesNotMatch(receiptSrc, /export function MatterWikiStatusDock/);
  assert.match(receiptSrc, /pp-inline-wiki-strip pp-stream-wiki-strip/);
  assert.match(receiptSrc, /useScopedWikiRollback/);
  assert.match(receiptSrc, /expectedCurrentSeqs/);
  assert.match(receiptSrc, /createWikiDiffLoader/);
  assert.match(receiptSrc, /isUnsupportedScopedRollbackError/);
  assert.doesNotMatch(receiptSrc, /\[activeFile,\s*diffByPath/);

  assert.match(drawerSrc, /method:\s*"project_wiki_rollback_revisions"/);
  assert.doesNotMatch(drawerSrc, /method:\s*"project_wiki_rollback_matter"/);
  assert.match(drawerSrc, /scope === "matter" && matterId/);
  assert.match(drawerSrc, /handleRevertMatterRevision/);
  assert.match(drawerSrc, /historyReqSeqRef/);
  assert.match(drawerSrc, /rollbackReqSeqRef/);
  assert.match(drawerSrc, /activePendingMatterRevert/);
  assert.match(drawerSrc, /historyData\.contextKey === drawerContextKey/);
  assert.match(drawerSrc, /isUnsupportedScopedRollbackError/);

  assert.match(engineSrc, /case "project_wiki_rollback_revisions":/);
  assert.match(remoteWsSrc, /"project_wiki_rollback_revisions"/);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("workspace", "project_wiki_rollback_revisions"), true);

  assert.match(winSrc, /sectionRef\.current === "tasks" \|\| !event\.payload\?\.channelId/);

  assert.doesNotMatch(cssSrc, /\.pp-wiki-async-dock\b/);
  assert.match(cssSrc, /\.pp-stream-wiki-strip\b/);
  assert.match(cssSrc, /\.pp-stream-wiki-strip\[data-kind="wiki_rollback"\]\s+\.pp-inline-wiki-label/);
  assert.match(cssSrc, /\.pp-inline-wiki-file:hover:not\(:disabled\)/);
  assert.match(cssSrc, /\.pp-inline-wiki-action:focus-visible/);
  assert.match(cssSrc, /\.pp-inline-wiki-conflict > span/);
  assert.match(cssSrc, /\.pp-inline-wiki-icon:not\(\[data-tone="muted"\]\)/);
  assert.match(shareCssSrc, /\.pp-task-thread-inner\[data-share-select="true"\]\s+\.pp-stream-wiki-strip/);
});
