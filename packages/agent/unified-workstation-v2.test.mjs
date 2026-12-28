import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { resolveTaskProjectCandidates } from "./engine-helpers.ts";
import { clampClaudeSystemInstructions } from "./runtime-adapter.ts";
import {
  buildSessionRotationSummaryNote,
  evaluateExternalSessionRotation,
} from "./session-context-guard.ts";
import {
  curateSpecialistMemory,
  detectHighSignalCraftSignal,
  parseSpecialistMemoryPlan,
} from "./specialist-memory-curator.ts";
import { parseStructuredReviewVerdictFromText } from "./orchestrator.ts";
import { DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID, UNBOUND_RUNTIME_PROVIDER_ID } from "./protocol.ts";
import { LATEST_LOCAL_SCHEMA_VERSION } from "./migrations/index.ts";
import { prepareExecutionWorkspace } from "./workspace-isolation.ts";
import { hasMeaningfulWorkspaceChanges } from "./workspace-diff.ts";
import { usesTemporaryMatterSession } from "./matter-relay.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { handleToolsAndSkillsMcpTool } from "./mcp/handlers-tools-skills.ts";
import { classifyMatterTimelineItem } from "../../src/shared/matter-thread-presentation.ts";
import { isChiefOfStaffAgent, selectSuggestedIndependentReviewer } from "../../src/shared/partner-squad.ts";
import { extractApprovalDetailSummary } from "../../src/shared/approval-presentation.ts";
import { learningReceiptIdentity, mergeLearningReceipts } from "../../src/shared/matter-review-learning.ts";
import { readFileSync } from "node:fs";

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), "keyline-v2-test-"));
  const store = new AgentStore(dir);
  return {
    dir,
    store,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("Migration 29 persists channel_sessions systemContextDigest and context usage across restarts", () => {
  const { dir, store, cleanup } = makeTempStore();
  try {
    const provider = store.workspace.upsertProvider({
      id: "codex-test",
      name: "Codex Test",
      kind: "cli_process",
      preset: "codex",
      command: "codex",
      available: true,
    });
    const session = store.workspace.upsertSession({
      channelId: DEFAULT_CHANNEL_ID,
      agentId: DEFAULT_AGENT_ID,
      runtimeProviderId: provider.id,
      externalSessionId: "ext-sess-123",
      cwd: dir,
      systemContextDigest: "abc123digest",
      contextInputTokens: 42_000,
      contextWindowTokens: 200_000,
      incrementTurns: true,
    });
    assert.equal(session.systemContextDigest, "abc123digest");
    assert.equal(session.contextInputTokens, 42_000);
    assert.equal(session.contextWindowTokens, 200_000);
    assert.equal(session.contextTurnCount, 1);

    assert.equal(
      store.workspace.getPersistedSystemContextDigest(provider.id, "ext-sess-123"),
      "abc123digest",
    );
    store.workspace.recordPersistedSystemContextDigest(provider.id, "ext-sess-123", "new-digest-999");
    assert.equal(
      store.workspace.getPersistedSystemContextDigest(provider.id, "ext-sess-123"),
      "new-digest-999",
    );
    const list = store.workspace.listPersistedSystemContextDigests(10);
    assert.equal(list.length, 1);
    assert.equal(list[0]?.digest, "new-digest-999");
  } finally {
    cleanup();
  }
});

test("DAG areDependenciesMet blocks downstream subtasks until upstream reviewer approves", () => {
  const { store, cleanup } = makeTempStore();
  try {
    const matter = store.createBackgroundTask({
      requestId: "req-root",
      title: "Root Matter",
      text: "Root",
      channelId: DEFAULT_CHANNEL_ID,
      assigneeAgentId: DEFAULT_AGENT_ID,
      taskKind: "matter",
    });
    const step1 = store.createBackgroundTask({
      requestId: "req-step1",
      title: "Step 1",
      text: "Build feature",
      channelId: DEFAULT_CHANNEL_ID,
      parentTaskId: matter.id,
      rootTaskId: matter.id,
      assigneeAgentId: DEFAULT_AGENT_ID,
      reviewerRuntimeProviderId: "rt:claude",
      taskKind: "subtask",
    });
    const step2 = store.createBackgroundTask({
      requestId: "req-step2",
      title: "Step 2",
      text: "Deploy after review",
      channelId: DEFAULT_CHANNEL_ID,
      parentTaskId: matter.id,
      rootTaskId: matter.id,
      assigneeAgentId: DEFAULT_AGENT_ID,
      taskKind: "subtask",
    });
    store.workspace.addDependency(step2.id, step1.id);
    assert.equal(store.workspace.areDependenciesMet(step2.id), false);

    // Mark step1 completed, but review is not yet approved -> step2 MUST stay blocked!
    store.db.prepare("UPDATE background_tasks SET status = 'completed' WHERE id = ?").run(step1.id);
    assert.equal(store.workspace.areDependenciesMet(step2.id), false);

    const review = store.workspace.createReview({ taskId: step1.id, reviewerRuntimeProviderId: "rt:claude", reviewerLabel: "Claude Code" });
    assert.equal(store.workspace.areDependenciesMet(step2.id), false);

    store.workspace.decideReview(review.id, "changes_requested", "Need fixes", ["Bug A"]);
    assert.equal(store.workspace.areDependenciesMet(step2.id), false);

    const review2 = store.workspace.createReview({ taskId: step1.id, reviewerRuntimeProviderId: "rt:claude", reviewerLabel: "Claude Code" });
    store.workspace.decideReview(review2.id, "approved", "LGTM", []);
    assert.equal(store.workspace.areDependenciesMet(step2.id), true);
  } finally {
    cleanup();
  }
});

test("migrateLegacyDirectChatsToArchivedMatters losslessly archives non-empty partner chats and preserves ext:*", () => {
  const { store, cleanup } = makeTempStore();
  try {
    const devAgent = store.workspace.upsertAgent({
      id: "agent:dev",
      name: "研发搭档",
      description: "写代码",
      systemPrompt: "研发",
      runtimeProviderId: UNBOUND_RUNTIME_PROVIDER_ID,
    });
    const devCh = store.workspace.createChannel({
      id: "channel:direct-dev",
      kind: "direct",
      title: "研发搭档",
      primaryAgentId: devAgent.id,
    });
    const emptyCh = store.workspace.createChannel({
      id: "channel:direct-empty",
      kind: "direct",
      title: "空伙伴",
      primaryAgentId: devAgent.id,
    });
    const extCh = store.workspace.createChannel({
      id: "ext:feishu:group1",
      kind: "direct",
      title: "飞书研发群",
      primaryAgentId: devAgent.id,
    });

    // Seed two standalone runs in devCh using real store.begin()
    const now = Date.now();
    const s1 = store.begin({ requestId: "r-1", text: "第一句需求", channelId: devCh.id, agentId: devAgent.id }, "第一句需求");
    store.saveAssistant(s1.id, s1.assistantId, "第一句回复");
    store.finish(s1.id, "completed", s1.assistantId, "第一句回复");
    const s2 = store.begin({ requestId: "r-2", text: "第二句追问", channelId: devCh.id, agentId: devAgent.id }, "第二句追问");
    store.saveAssistant(s2.id, s2.assistantId, "第二句回复");
    store.finish(s2.id, "completed", s2.assistantId, "第二句回复");

    const res = store.migrateLegacyDirectChatsToArchivedMatters(now);
    assert.equal(res.migratedCount, 1);
    assert.equal(res.archivedEmptyCount, 1);
    assert.equal(res.matterIds.length, 1);

    // Migrated Matter is closed (never pollutes active tasks) and holds both turns natively!
    const xray = store.getMatterXray(res.matterIds[0]);
    assert.equal(xray.matter.task.disposition, "closed");
    assert.ok(xray.matter.task.closedAt);
    assert.equal(xray.matter.task.text, "第一句需求");
    const followups = store.listMatterFollowupsWithResults(res.matterIds[0]);
    assert.equal(followups.length, 1);
    assert.equal(followups[0]?.text, "第二句追问");
    assert.equal(followups[0]?.result?.text, "第二句回复");

    // Empty legacy direct chat archived; external Feishu channel untouched!
    assert.equal(store.workspace.getChannel(emptyCh.id).archived, true);
    assert.equal(store.workspace.getChannel(extCh.id).archived, false);

    // Idempotent on second call
    const res2 = store.migrateLegacyDirectChatsToArchivedMatters(now + 1000);
    assert.equal(res2.migratedCount, 0);
  } finally {
    cleanup();
  }
});

test("resolveTaskProjectCandidates distinguishes high-confidence, ambiguous, and unrelated tasks", () => {
  const projects = [
    {
      id: "p1", orgId: "org:default", slug: "keyline", name: "Keyline",
      description: "桌面工作台与伙伴编排", instructions: "审批卡片与多引擎",
      defaultCwd: "/repos/Keyline", archived: false, createdAt: 1, updatedAt: 1,
    },
    {
      id: "p2", orgId: "org:default", slug: "keyline-cloud", name: "Keyline Cloud",
      description: "云端同步与审批转发服务", instructions: "云端多引擎额度",
      defaultCwd: "/repos/Keyline-Cloud", archived: false, createdAt: 1, updatedAt: 1,
    },
  ];
  const high = resolveTaskProjectCandidates(projects, "修复 Keyline 桌面端布局", "在 /repos/Keyline 下修一下按钮");
  assert.equal(high.confidence, "high");
  assert.equal(high.matched?.id, "p1");

  const ambig = resolveTaskProjectCandidates(projects, "优化多引擎与审批逻辑", "调整审批与多引擎处理细节");
  assert.equal(ambig.confidence, "ambiguous");
  assert.equal(ambig.candidates.length, 2);

  const none = resolveTaskProjectCandidates(projects, "周末去杭州旅游攻略", "推荐三家西湖边好吃的餐厅");
  assert.equal(none.confidence, "none");
  assert.equal(none.matched, undefined);
});

test("clampClaudeSystemInstructions keeps prompt within 24KB budget", () => {
  const huge = "A".repeat(20_000) + "\nTAIL_MARKER\n" + "B".repeat(10_000);
  const clamped = clampClaudeSystemInstructions(huge, 24_000);
  assert.ok(clamped.length <= 24_000);
  assert.ok(clamped.includes("AAAA"));
  assert.ok(clamped.includes("BBBB"));
});

test("evaluateExternalSessionRotation triggers conservatively on saturation only", () => {
  assert.equal(evaluateExternalSessionRotation({ contextTurnCount: 3, contextInputTokens: 150_000, contextWindowTokens: 200_000 }), undefined);
  assert.equal(evaluateExternalSessionRotation({ contextTurnCount: 7, contextInputTokens: 160_000, contextWindowTokens: 200_000 }), "window");
  assert.equal(evaluateExternalSessionRotation({ contextTurnCount: 8, contextInputTokens: 130_000, contextWindowTokens: 1_000_000 }), "input");
  assert.equal(evaluateExternalSessionRotation({ contextTurnCount: 36 }), "turns");
  assert.ok(buildSessionRotationSummaryNote("window", "上次改完了测试").includes("上次改完了测试"));
});

test("specialist-memory-curator enforces anti-pollution gates and project-leak guard", async () => {
  assert.equal(detectHighSignalCraftSignal("这次先跳过单测直接改", "correction"), false);
  assert.equal(detectHighSignalCraftSignal("以后写方案永远先给结论再列证据，别写官话", "correction"), true);

  const plan = await curateSpecialistMemory(
    {
      agent: { id: "agent:dev", name: "研发搭档", description: "写代码", isSecretary: false, memoryMode: "shared_global" },
      matterId: "m1",
      matterTitle: "重构模块",
      projectName: "Keyline",
      projectSlug: "keyline",
      projectCwd: "/repos/Keyline",
      triggerKind: "correction",
      userText: "以后写单测永远不要用假 mock 糊弄，必须测真实逻辑",
      existingAgentMemories: [],
      existingGlobalMemories: [],
    },
    async () => JSON.stringify({
      skip: false,
      entries: [
        { scope: "agent", key: "单测规范", value: "禁止使用空 mock 糊弄测试，优先测真实核心路径" },
        { scope: "agent", key: "项目路径泄露", value: "Keyline 仓库路径在 /repos/Keyline/packages/agent" },
      ],
    }),
  );
  assert.equal(plan.skip, false);
  assert.equal(plan.entries.length, 1);
  assert.equal(plan.entries[0]?.scope, "global");
  assert.equal(plan.entries[0]?.key, "单测规范");
});

test("parseStructuredReviewVerdictFromText distinguishes approved vs changes_requested with issues", () => {
  const pass = parseStructuredReviewVerdictFromText("结论：通过，未发现严重风险，可以直接采用。");
  assert.equal(pass.verdict, "approved");

  const fail = parseStructuredReviewVerdictFromText(
    "结论：存在风险，需修改。\n- 风险1：缺少输入边界校验会导致崩溃\n- 问题2：并发写入存在竞态错误",
  );
  assert.equal(fail.verdict, "changes_requested");
  assert.equal(fail.issues.length, 2);

  // Negated verdicts must NEVER match explicitApproved!
  for (const negated of [
    "结论：不予通过，缺少必要错误处理。",
    "结论：暂不通过，请补充边界测试。",
    "结论：无法通过，存在权限绕过风险。",
    "结论：不能通过，核心逻辑未闭环。",
    "结论：未通过。",
  ]) {
    assert.equal(parseStructuredReviewVerdictFromText(negated).verdict, "changes_requested", negated);
  }

  // Negated bullets must be filtered out of `issues`
  const cleanWithNegatedBullets = parseStructuredReviewVerdictFromText(
    "复核完成。\n- 无明显安全风险\n- 未发现数据丢失问题\n- 没有性能退化风险",
  );
  assert.equal(cleanWithNegatedBullets.verdict, "approved");
  assert.deepEqual(cleanWithNegatedBullets.issues, []);

  // Escalated must be evaluated BEFORE issues.length > 0
  const escalatedWithIssues = parseStructuredReviewVerdictFromText(
    "存在重大分歧，需老板拍板决定架构方向。\n- 风险1：方案 A 与方案 B 迁移成本差异巨大",
  );
  assert.equal(escalatedWithIssues.verdict, "escalated");
  assert.equal(escalatedWithIssues.issues.length, 1);
});

test("Migration v30 adds idx_channel_sessions_provider_ext index and task_reviews.acknowledged_action", () => {
  const { store, cleanup } = makeTempStore();
  try {
    assert.ok(LATEST_LOCAL_SCHEMA_VERSION >= 30);
    const indexes = store.db.prepare("PRAGMA index_list(channel_sessions)").all();
    assert.ok(indexes.some((idx) => idx.name === "idx_channel_sessions_provider_ext"));
    const cols = store.db.prepare("PRAGMA table_info(task_reviews)").all();
    assert.ok(cols.some((c) => c.name === "acknowledged_action"));

    const reviewer = store.workspace.upsertAgent({
      id: "agent:rev-v30",
      name: "复核员",
      description: "审校",
      systemPrompt: "审校",
      runtimeProviderId: UNBOUND_RUNTIME_PROVIDER_ID,
    });
    const matter = store.createBackgroundTask({
      requestId: "req-v30",
      title: "V30 审校",
      text: "测试",
      channelId: DEFAULT_CHANNEL_ID,
      ownerAgentId: DEFAULT_AGENT_ID,
      assigneeAgentId: DEFAULT_AGENT_ID,
      taskKind: "matter",
    });
    const review = store.workspace.createReview({ taskId: matter.id, reviewerAgentId: reviewer.id });
    const acked = store.workspace.setReviewAcknowledgedAction(review.id, "accept");
    assert.equal(acked.acknowledgedAction, "accept");
  } finally {
    cleanup();
  }
});

test("worktree reuse never auto-deletes worktree and hasMeaningfulWorkspaceChanges checks ahead commits and fails closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-wt-safety-"));
  try {
    const repoDir = join(dir, "repo");
    const dataDir = join(dir, "data");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@keyline.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "index.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
    const baseHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    const ws1 = await prepareExecutionWorkspace({
      dataDir,
      runId: "run-1",
      worktreeKey: "matter-keep",
      baseCwd: repoDir,
      policy: "git_worktree",
      briefMarkdown: "# 1",
      attachments: [],
    });
    assert.equal(ws1.usedWorktree, true);
    assert.equal(ws1.worktreeBaseHead, baseHead);
    assert.equal(await hasMeaningfulWorkspaceChanges(ws1.cwd, repoDir, ws1.worktreeBaseHead), false);

    // Commit inside detached worktree -> clean git status, but ahead of baseHead!
    writeFileSync(join(ws1.cwd, "index.ts"), "export const x = 2;\n", "utf8");
    execFileSync("git", ["add", "index.ts"], { cwd: ws1.cwd });
    execFileSync("git", ["commit", "-q", "-m", "agent commit"], { cwd: ws1.cwd });
    assert.equal(await hasMeaningfulWorkspaceChanges(ws1.cwd, repoDir, ws1.worktreeBaseHead), true);
    assert.equal(await hasMeaningfulWorkspaceChanges(ws1.cwd, baseHead), true);

    // Reuse existing worktree -> cleanup() MUST be a no-op!
    const ws2 = await prepareExecutionWorkspace({
      dataDir,
      runId: "run-2",
      worktreeKey: "matter-keep",
      baseCwd: repoDir,
      policy: "git_worktree",
      briefMarkdown: "# 2",
      attachments: [],
    });
    assert.equal(ws2.reusedExistingWorktree, true);
    await ws2.cleanup();
    assert.equal(existsSync(ws2.cwd), true, "reused worktree must NEVER be deleted by cleanup()");

    // Fail-closed: corrupt .git marker inside a dir must return true rather than false!
    const corruptDir = join(dir, "corrupt-wt");
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, ".git"), "gitdir: /nonexistent/invalid/gitdir\n", "utf8");
    assert.equal(await hasMeaningfulWorkspaceChanges(corruptDir, repoDir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQL null-safety for mutating subtasks, parallel read-only session isolation, and global directory write-lock", () => {
  const { store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    // 1. Parallel read-only subtasks get isolated temporary sessions
    assert.equal(usesTemporaryMatterSession("subtask", "sub:1", "readonly"), true);
    assert.equal(usesTemporaryMatterSession("subtask", "sub:1", "workspace_write"), false);

    const org = engine.handle("organization_upsert", { name: "并发隔离测试", mission: "测试锁与会话" });
    const sharedRepoDir = mkdtempSync(join(tmpdir(), "keyline-shared-repo-"));
    try {
      const project = engine.handle("project_upsert", {
        orgId: org.id,
        name: "CoreRepo",
        defaultCwd: sharedRepoDir,
      });
      const dev = engine.handle("agent_upsert", {
        orgId: org.id,
        name: "研发搭档",
        description: "写代码",
      });
      const org2 = engine.handle("organization_upsert", { name: "并发只读工作区", mission: "独立伙伴", activate: false });
      const qa = engine.handle("agent_upsert", {
        orgId: org2.id,
        name: "测试搭档",
        description: "写测试",
      });

      const matter1 = engine.handle("matter_create", {
        orgId: org.id,
        projectId: project.id,
        title: "任务 1",
        text: "实现 A",
        ownerAgentId: dev.id,
      });
      const matter2 = engine.handle("matter_create", {
        orgId: org.id,
        projectId: project.id,
        title: "任务 2",
        text: "实现 B",
        ownerAgentId: dev.id,
      });

      // Mark matter1 root completed, create a RUNNING mutating subtask with execution_safety_mode = NULL
      const rootRun = store.begin({
        requestId: "r-m1",
        text: "实现 A",
        channelId: matter1.task.channelId,
        agentId: dev.id,
      }, "实现 A", matter1.task.id);
      store.finish(rootRun.id, "completed");

      const mutSub = store.createBackgroundTask({
        orgId: org.id,
        projectId: project.id,
        requestId: "sub-mut-null",
        title: "修改核心代码",
        text: "修改",
        channelId: matter1.task.channelId,
        parentTaskId: matter1.task.id,
        rootTaskId: matter1.task.id,
        assigneeAgentId: dev.id,
        taskKind: "subtask",
      });
      // Start mutSub (execution_safety_mode is NULL in DB!)
      store.begin({
        requestId: "r-sub-mut",
        text: "修改",
        channelId: matter1.task.channelId,
        agentId: dev.id,
      }, "修改", mutSub.id);

      // SQL null-safety: MUST return true even when execution_safety_mode IS NULL!
      assert.equal(store.background.hasActiveMutatingMatterAgentTurn(matter1.task.id, dev.id), true);

      // Queue a readonly subtask for the SAME (matter1, dev) -> must be blocked behind mutSub
      const roSameAgent = store.createBackgroundTask({
        orgId: org.id,
        projectId: project.id,
        requestId: "sub-ro-same",
        title: "同伙伴只读检查",
        text: "只读检查",
        channelId: matter1.task.channelId,
        parentTaskId: matter1.task.id,
        rootTaskId: matter1.task.id,
        assigneeAgentId: dev.id,
        executionSafetyMode: "readonly",
        taskKind: "subtask",
      });
      // Queue a readonly subtask for a DIFFERENT agent (qa) on matter1 -> NOT blocked by dir write lock!
      const roOtherAgent = store.createBackgroundTask({
        orgId: org.id,
        projectId: project.id,
        requestId: "sub-ro-other",
        title: "其他伙伴只读调研",
        text: "只读调研",
        channelId: matter1.task.channelId,
        parentTaskId: matter1.task.id,
        rootTaskId: matter1.task.id,
        assigneeAgentId: qa.id,
        executionSafetyMode: "readonly",
        taskKind: "subtask",
      });

      const runnable = engine.orchestrator.selectRunnableTasks();
      const runnableIds = new Set(runnable.map((r) => r.task.id));
      assert.equal(runnableIds.has(roSameAgent.id), false, "readonly subtask for same agent must wait while mutating subtask with NULL safety mode runs");
      assert.equal(runnableIds.has(matter2.task.id), false, "global directory write lock must block mutating Matter 2 sharing same project defaultCwd");
      assert.equal(runnableIds.has(roOtherAgent.id), true, "readonly subtask for another agent may still run concurrently");
    } finally {
      rmSync(sharedRepoDir, { recursive: true, force: true });
    }
  } finally {
    engine.close();
    cleanup();
  }
});

test("projectAssignDisambiguation pauses queued root Matter, binds project & cwd on approval, and resumes without duplicate followup or cancelling on reject", () => {
  const { store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const org = engine.handle("organization_upsert", { name: "项目消歧团队", mission: "测试" });
    const dirA = mkdtempSync(join(tmpdir(), "keyline-proj-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "keyline-proj-b-"));
    try {
      const p1 = engine.handle("project_upsert", {
        orgId: org.id,
        name: "Keyline",
        description: "桌面工作台与多引擎审批",
        instructions: "审批与多引擎逻辑",
        defaultCwd: dirA,
      });
      engine.handle("project_upsert", {
        orgId: org.id,
        name: "Keyline Cloud",
        description: "云端同步与多引擎审批",
        instructions: "审批与多引擎服务",
        defaultCwd: dirB,
      });
      const dev = engine.handle("agent_upsert", { orgId: org.id, name: "研发", description: "主力研发" });

      // Case 1: Approve -> binds selected project + defaultCwd, unblocks original root task, zero duplicate followups
      const m1 = engine.handle("matter_create", {
        orgId: org.id,
        projectId: "auto",
        title: "优化多引擎与审批逻辑",
        text: "调整多引擎与审批处理细节",
        ownerAgentId: dev.id,
      });
      const approvals1 = store.workspace.listApprovals({ rootTaskId: m1.task.id, status: "pending" });
      assert.equal(approvals1.length, 1);
      assert.equal(approvals1[0].detail.projectAssignDisambiguation, true);
      assert.equal(engine.orchestrator.hasWaiter(approvals1[0].id), false, "must NOT leak an orphaned waiter in pendingApprovals");
      assert.equal(
        engine.orchestrator.selectRunnableTasks().some((c) => c.task.id === m1.task.id),
        false,
        "root task MUST remain paused while projectAssignDisambiguation is pending",
      );

      engine.handle("approval_resolve", {
        approvalId: approvals1[0].id,
        status: "approved",
        chosenOptionId: `project:${p1.id}`,
      });
      const updated1 = store.background.task(m1.task.id);
      assert.equal(updated1.projectId, p1.id);
      assert.equal(updated1.workspacePath, dirA);
      assert.equal(store.listFollowupsForMatter(m1.task.id).length, 0, "must NOT spawn bogus duplicate followup");
      assert.equal(
        engine.orchestrator.selectRunnableTasks().some((c) => c.task.id === m1.task.id),
        true,
        "original queued root task must become immediately runnable after project disambiguation",
      );

      // Case 2: Reject -> treats as independent Matter (projectId = null), NEVER cancels Matter!
      const m2 = engine.handle("matter_create", {
        orgId: org.id,
        projectId: "auto",
        title: "优化多引擎与审批细节",
        text: "调整多引擎与审批模块",
        ownerAgentId: dev.id,
      });
      const approvals2 = store.workspace.listApprovals({ rootTaskId: m2.task.id, status: "pending" });
      assert.equal(approvals2.length, 1);
      engine.handle("approval_resolve", {
        approvalId: approvals2[0].id,
        status: "rejected",
      });
      const updated2 = store.background.task(m2.task.id);
      assert.equal(updated2.projectId, undefined);
      assert.notEqual(updated2.matterPhase, "cancelled");
      assert.equal(store.listFollowupsForMatter(m2.task.id).length, 0);
      assert.equal(
        engine.orchestrator.selectRunnableTasks().some((c) => c.task.id === m2.task.id),
        true,
      );
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  } finally {
    engine.close();
    cleanup();
  }
});

test("learning receipts enforce private_only, persist undo + restore previousValue, hide duplicate thread status rows, and avoid memory_jobs leaks", async () => {
  const { store, cleanup } = makeTempStore();
  const customEvents = [];
  const engine = new AgentEngine(store, async () => ({}), () => {}, (ev, payload) => {
    customEvents.push({ ev, payload });
  });
  try {
    // 1. v32 converges curated memories into global scope and mcpPolicy.memoryWrite=false skips curation
    const privPlan = parseSpecialistMemoryPlan(
      JSON.stringify({ skip: false, entries: [{ scope: "global", key: "语言", value: "始终用简洁中文回复" }] }),
      { agent: { id: "agent:priv", name: "私密伙伴", description: "测试", memoryMode: "private_only" } },
    );
    assert.equal(privPlan.entries[0]?.scope, "global");

    const blockedPlan = await curateSpecialistMemory(
      {
        agent: { id: "agent:nomem", name: "禁写伙伴", description: "测试", memoryMode: "shared_global", mcpPolicy: { memoryWrite: false } },
        matterId: "m-x",
        matterTitle: "T",
        triggerKind: "correction",
        userText: "以后写方案永远先给结论再列证据，别写官话",
        existingAgentMemories: [],
        existingGlobalMemories: [],
      },
      async () => { throw new Error("should not call completer when memoryWrite is false"); },
    );
    assert.equal(blockedPlan.skip, true);

    // 2. Approval preference learning captures previousValue, persists mailbox receipt, and undo restores previousValue + marks undone=true
    const dev = engine.handle("agent_upsert", { name: "专精开发", description: "研发", memoryMode: "private_only" });
    const matter = engine.handle("matter_create", { title: "测试偏好记忆", text: "写代码", ownerAgentId: dev.id });
    const scope = "global";
    const key = "pref_test_rule";
    store.memoryUpdate(scope, key, "旧偏好：默认使用严格模式", "user");

    const ap = engine.orchestrator.createDetachedApproval({
      channelId: matter.task.channelId,
      taskId: matter.task.id,
      rootTaskId: matter.task.id,
      agentId: dev.id,
      actionKind: "owner_escalation",
      title: "确认编码规范",
      summary: "选择编码规范",
      options: [{ id: "opt1", label: "先写单测" }],
      detail: { preferenceKey: key },
    });

    engine.handle("approval_resolve", {
      approvalId: ap.id,
      status: "approved",
      chosenOptionId: "opt1",
      rememberPreference: true,
      preferenceText: "新偏好：始终先写单测再实现",
    });

    const learnedEvent = customEvents.find((e) => e.ev === "learning-receipt");
    assert.ok(learnedEvent, "approval preference learning must emit learning-receipt");
    assert.equal(learnedEvent.payload.previousValue, "旧偏好：默认使用严格模式");
    const persistedMail = store.findLearningReceipt(scope, key);
    assert.ok(persistedMail, "approval learning receipt must be durably persisted in agent_mailbox");

    // Thread presentation must hide status mail carrying learningReceipt to prevent duplicate rendering
    const hiddenPres = classifyMatterTimelineItem(
      {
        id: `mail:${persistedMail.mailId}`,
        kind: "mail",
        subKind: "status",
        title: "已沉淀",
        body: "测试",
        at: Date.now(),
        metadata: { learningReceipt: persistedMail.receipt },
      },
      { rootTaskId: matter.task.id },
    );
    assert.equal(hiddenPres.kind, "hidden");

    // Undo MUST restore previousValue, persist undone=true on mailbox, and emit live undone receipt!
    const undoRes = engine.handle("memory_undo_learning_receipt", {
      scope,
      key,
      receiptId: learnedEvent.payload.id,
    });
    assert.equal(undoRes.restored, true);
    assert.equal(undoRes.undone, true);
    assert.equal(store.memory.list().find((m) => m.scope === scope && m.key === key)?.value, "旧偏好：默认使用严格模式");
    assert.equal(store.findLearningReceipt(scope, key)?.receipt.undone, true);
    const undoneEvent = [...customEvents].reverse().find((e) => e.ev === "learning-receipt");
    assert.equal(undoneEvent?.payload.undone, true);

    // 3. Direct chat finish must NOT leak rows into memory_jobs
    const beforeJobs = store.db.prepare("SELECT COUNT(*) AS n FROM memory_jobs").get().n;
    const directRun = store.begin({ requestId: "direct-no-memjob", text: "hi", channelId: DEFAULT_CHANNEL_ID, agentId: DEFAULT_AGENT_ID }, "hi");
    store.finish(directRun.id, "completed");
    const afterJobs = store.db.prepare("SELECT COUNT(*) AS n FROM memory_jobs").get().n;
    assert.equal(afterJobs, beforeJobs);
  } finally {
    engine.close();
    cleanup();
  }
});

test("review round matching by reviewRunId, DAG markSkipped unblock, matter_review_action close, and matter_independent_verify provider selection", () => {
  const { store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const pCodex = store.workspace.upsertProvider({ id: "prov:codex", name: "Codex", kind: "cli_process", preset: "codex", command: "codex", available: true });
    const pClaude = store.workspace.upsertProvider({ id: "prov:claude", name: "Claude", kind: "cli_process", preset: "claude", command: "claude", available: true });
    const org = engine.handle("organization_upsert", { name: "复核团队", mission: "测试" });
    const owner = engine.handle("agent_upsert", { orgId: org.id, name: "主责研发", description: "研发", runtimeProviderId: pCodex.id });

    const matter = engine.handle("matter_create", { orgId: org.id, title: "多轮复核事项", text: "交付代码", ownerAgentId: owner.id });

    // 1. DAG markSkipped unblocks downstream task even when skipped task had a reviewerRuntimeProviderId!
    const step1 = store.createBackgroundTask({
      orgId: org.id, requestId: "dag-skip-1", title: "步骤1", text: "步骤1",
      channelId: matter.task.channelId, parentTaskId: matter.task.id, rootTaskId: matter.task.id,
      assigneeAgentId: owner.id, reviewerRuntimeProviderId: pClaude.id, taskKind: "subtask",
    });
    const step2 = store.createBackgroundTask({
      orgId: org.id, requestId: "dag-skip-2", title: "步骤2", text: "步骤2",
      channelId: matter.task.channelId, parentTaskId: matter.task.id, rootTaskId: matter.task.id,
      assigneeAgentId: owner.id, taskKind: "subtask",
    });
    store.workspace.addDependency(step2.id, step1.id);
    assert.equal(store.workspace.areDependenciesMet(step2.id), false);
    store.background.markSkipped(step1.id, "跳过步骤1", Date.now());
    assert.equal(store.workspace.areDependenciesMet(step2.id), true);

    // 2. Multi-round review matching matches by reviewRunId === sub.runId first
    const revSub1 = store.createBackgroundTask({
      orgId: org.id, requestId: "indep-rev-1", title: "第一轮复核", text: "复核1",
      channelId: matter.task.channelId, parentTaskId: matter.task.id, rootTaskId: matter.task.id,
      assigneeAgentId: owner.id, runtimeProviderId: pClaude.id, taskKind: "review",
    });
    const revRun1 = store.begin({ requestId: "rr-1", text: "复核1", channelId: matter.task.channelId, agentId: owner.id }, "复核1", revSub1.id);
    store.finish(revRun1.id, "completed");
    const revRec1 = store.workspace.createReview({ taskId: matter.task.id, reviewerRuntimeProviderId: pClaude.id, reviewRunId: revRun1.id });
    store.workspace.decideReview(revRec1.id, "changes_requested", "第一轮发现问题", ["Bug 1"]);

    const revSub2 = store.createBackgroundTask({
      orgId: org.id, requestId: "indep-rev-2", title: "第二轮复核", text: "复核2",
      channelId: matter.task.channelId, parentTaskId: matter.task.id, rootTaskId: matter.task.id,
      assigneeAgentId: owner.id, runtimeProviderId: pClaude.id, taskKind: "review",
    });
    const revRun2 = store.begin({ requestId: "rr-2", text: "复核2", channelId: matter.task.channelId, agentId: owner.id }, "复核2", revSub2.id);
    store.finish(revRun2.id, "completed");
    const revRec2 = store.workspace.createReview({ taskId: matter.task.id, reviewerRuntimeProviderId: pClaude.id, reviewRunId: revRun2.id });
    store.workspace.decideReview(revRec2.id, "approved", "第二轮通过", []);

    const xray = store.getMatterXray(matter.task.id);
    const tl1 = xray.timeline.find((ev) => ev.kind === "subtask_event" && ev.taskId === revSub1.id);
    const tl2 = xray.timeline.find((ev) => ev.kind === "subtask_event" && ev.taskId === revSub2.id);
    assert.equal(tl1?.metadata?.reviewId, revRec1.id);
    assert.equal(tl2?.metadata?.reviewId, revRec2.id);

    // 3. matter_review_action 'accept' persists acknowledgedAction='accept' and closes the Matter
    const afterAccept = engine.handle("matter_review_action", {
      taskId: matter.task.id,
      reviewId: revRec1.id,
      action: "accept",
    });
    assert.equal(afterAccept.matter.task.disposition, "closed");
    assert.ok(afterAccept.matter.task.closedAt);
    assert.equal(store.workspace.listReviews(matter.task.id).find((r) => r.id === revRec1.id)?.acknowledgedAction, "accept");

    // 4. matter_independent_verify with explicit reviewerProviderId uses ownerAgentId with cross-engine provider
    const verifyRes = engine.handle("matter_independent_verify", {
      taskId: matter.task.id,
      reviewerProviderId: pClaude.id,
    });
    const dispatchedRevTask = store.listSubtasksForMatter(matter.task.id, true)
      .filter((s) => s.taskKind === "review")
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    assert.equal(dispatchedRevTask?.assigneeAgentId, owner.id, "explicit reviewerProviderId must keep single workspace partner");
    assert.equal(dispatchedRevTask?.runtimeProviderId, pClaude.id);
    assert.ok(verifyRes);

    // 5. Saved review config respects reviewerProviderId
    engine.handle("workspace_review_settings_set", {
      reviewerProviderId: pCodex.id,
    });
    engine.handle("matter_independent_verify", { taskId: matter.task.id });
    const dispatchedSaved = store.listSubtasksForMatter(matter.task.id, true)
      .filter((s) => s.taskKind === "review")
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    assert.equal(dispatchedSaved?.assigneeAgentId, owner.id);
    assert.equal(dispatchedSaved?.runtimeProviderId, pCodex.id);
  } finally {
    engine.close();
    cleanup();
  }
});

test("project tool execution isolation and skill_list category boundaries + explicit $skill read access", async () => {
  const { dir, store, cleanup } = makeTempStore();
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
  });
  try {
    const org = store.workspace.upsertOrganization({ name: "隔离组织", mission: "测试" });
    const projA = store.workspace.upsertProject({ orgId: org.id, name: "ProjA" });
    const projB = store.workspace.upsertProject({ orgId: org.id, name: "ProjB" });
    const specialist = store.workspace.upsertAgent({
      orgId: org.id,
      name: "专精伙伴",
      description: "测试",
      extensionIds: ["*"],
      skillIds: [],
    });

    const toolDir = join(dir, "proj-a-tool");
    mkdirSync(toolDir, { recursive: true });
    writeFileSync(join(toolDir, "manifest.json"), JSON.stringify({
      slug: "proj-a-only",
      title: "项目 A 专用工具",
      description: "只在项目 A 可用",
      version: "1.0.0",
      entry: "tool.mjs",
      ui: "schema",
      permissions: [],
    }), "utf8");
    writeFileSync(join(toolDir, "tool.mjs"), "export default async function run() { return { output: { ok: true } }; }\n", "utf8");
    const toolA = store.workspace.upsertTool({
      slug: "proj-a-only",
      title: "项目 A 专用工具",
      sourceKind: "community_package",
      packageDir: toolDir,
    });
    store.db.prepare("UPDATE tool_registry SET project_id = ? WHERE id = ?").run(projA.id, toolA.id);

    // Install custom skill whose name/description contains "assets" / "rapid" (must NOT falsely trigger engineering via `ts`/`api`!)
    store.skills.import([
      "---",
      "name: brand-assets-rapid",
      "description: Manage brand assets and rapid visual layout",
      "---",
      "",
      "# Brand Assets",
      "Use clean typography.",
    ].join("\n"), true);

    const taskB = store.createBackgroundTask({
      orgId: org.id,
      projectId: projB.id,
      requestId: "task-proj-b",
      title: "项目 B 任务",
      text: "在项目 B 执行",
      channelId: DEFAULT_CHANNEL_ID,
      ownerAgentId: specialist.id,
      assigneeAgentId: specialist.id,
      taskKind: "matter",
    });
    const runB = store.begin({ requestId: "run-proj-b", text: "test", channelId: DEFAULT_CHANNEL_ID, agentId: specialist.id }, "test", taskB.id);
    const issued = await bridge.issueToken({
      runId: runB.id,
      channelId: DEFAULT_CHANNEL_ID,
      agentId: specialist.id,
      taskId: taskB.id,
      rootTaskId: taskB.id,
      role: "leader",
      agent: specialist,
      taskDir: dir,
      cwd: dir,
      explicitSkillIds: ["brand-assets-rapid"],
    });

    const rpc = async (name, args) => {
      const res = await fetch(issued.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${issued.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return res.json();
    };

    // Calling project A's tool from project B MUST fail in keyline_run_tool & keyline_render_tool!
    const origGetTool = store.workspace.getTool.bind(store.workspace);
    const origFindTool = store.workspace.findTool.bind(store.workspace);
    store.workspace.getTool = (idOrSlug) => {
      const rec = origGetTool(idOrSlug);
      return rec.id === toolA.id ? { ...rec, projectId: projA.id } : rec;
    };
    store.workspace.findTool = (idOrSlug) => {
      const rec = origFindTool(idOrSlug);
      return rec && rec.id === toolA.id ? { ...rec, projectId: projA.id } : rec;
    };
    try {
      const runToolRes = await rpc("keyline_run_tool", { toolId: toolA.id, input: {} });
      assert.ok(runToolRes.error, "project-scoped tool must be rejected when run from another project");
      assert.match(runToolRes.error.message, /其他项目专属工具/);

      // Direct handler check for keyline_render_tool as well
      await assert.rejects(
        () => handleToolsAndSkillsMcpTool(
          {
            store,
            callbacks: {
              hostCall: async () => ({}),
              onTaskCreated: () => {},
              onMailSent: () => {},
              onSubmitReview: () => ({}),
              requestApproval: async () => "approved",
              listRunningAgentCounts: () => ({}),
            },
            assertActiveGrant: () => {},
            skillTemplateVars: () => ({}),
            syncPartnerSkills: () => [],
            refreshRunGrantAgent: () => {},
            unlockRunGrantToolsets: () => {},
          },
          {
            token: issued.token,
            runId: runB.id,
            channelId: DEFAULT_CHANNEL_ID,
            agentId: specialist.id,
            taskId: taskB.id,
            rootTaskId: taskB.id,
            role: "leader",
            agent: specialist,
            taskDir: dir,
            cwd: dir,
          },
          "keyline_render_tool",
          { toolId: toolA.id },
        ),
        /其他项目专属工具/,
      );
    } finally {
      store.workspace.getTool = origGetTool;
      store.workspace.findTool = origFindTool;
    }

    // skill_list: category word boundaries + readable annotation
    const listRes = await rpc("skill_list", {});
    const listedSkills = JSON.parse(listRes.result.content[0].text).skills;
    const brandSkill = listedSkills.find((s) => s.id === "brand-assets-rapid");
    assert.ok(brandSkill);
    assert.notEqual(brandSkill.category, "engineering", "'assets'/'rapid' must NOT falsely match ts/api engineering regex");
    assert.equal(brandSkill.readable, true, "explicitly invoked $skill must be annotated readable: true");

    // skill_read: succeeds for explicitly invoked $skill even on specialist without binding
    const readRes = await rpc("skill_read", { id: "brand-assets-rapid" });
    assert.ok(!readRes.error, readRes.error?.message);
    assert.match(JSON.parse(readRes.result.content[0].text).content, /Brand Assets/);
  } finally {
    await bridge.close();
    cleanup();
  }
});

test("migrateLegacyDirectChatsToArchivedMatters protects canonical/running channels, uses per-run keys & explicit title_source, and matches authoritative bundle counts", () => {
  const { store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const dev = engine.handle("agent_upsert", { name: "测试研发", description: "写代码" });
    const canonicalCh = store.workspace.ensureAgentDirectChannel(dev);

    // Seed two runs on canonicalCh (one completed, one failed with error)
    const r1 = store.begin({ requestId: "leg-1", text: "第一轮", channelId: canonicalCh.id, agentId: dev.id }, "第一轮");
    store.saveAssistant(r1.id, r1.assistantId, "回复1");
    store.finish(r1.id, "completed");
    const r2 = store.begin({ requestId: "leg-2", text: "第二轮失败", channelId: canonicalCh.id, agentId: dev.id }, "第二轮失败");
    store.finish(r2.id, "failed", "模拟错误");

    // Bundle authoritative legacy count & channel annotation
    const bundleBefore = engine.handle("channel_workspace_bundle", {});
    assert.ok(bundleBefore.legacyMigratableChannelIds.includes(canonicalCh.id));
    assert.equal(bundleBefore.legacyChatCount, bundleBefore.legacyMigratableChannelIds.length);
    assert.equal(bundleBefore.channels.find((c) => c.id === canonicalCh.id)?.hasUnmigratedRuns, true);

    // First migration: migrates both runs, keeps canonicalCh unarchived, sets title_source='explicit', preserves failed status+error
    const res1 = store.migrateLegacyDirectChatsToArchivedMatters(Date.now());
    assert.equal(res1.migratedCount, 1);
    assert.equal(store.workspace.getChannel(canonicalCh.id).archived, false, "partner canonical direct channel must NEVER be archived");
    const migratedMatter = store.background.task(res1.matterIds[0]);
    assert.equal(migratedMatter.titleSource, "explicit");
    const followups1 = store.listFollowupsForMatter(migratedMatter.id, true);
    assert.equal(followups1.length, 1);
    assert.equal(followups1[0].status, "failed");
    assert.equal(followups1[0].error, "模拟错误");

    // Accrue ONE MORE run on the same canonical channel and migrate again -> runs[0] must NOT be dropped and migratedCount increments!
    const r3 = store.begin({ requestId: "leg-3", text: "新增第三轮", channelId: canonicalCh.id, agentId: dev.id }, "新增第三轮");
    store.saveAssistant(r3.id, r3.assistantId, "回复3");
    store.finish(r3.id, "completed");
    const migratedBefore2 = store.background.task(migratedMatter.id);
    const res2 = store.migrateLegacyDirectChatsToArchivedMatters(Date.now() + 5000);
    assert.equal(res2.migratedCount, 1, "incremental re-migration attaching new runs must increment migratedCount");
    assert.ok(res2.matterIds.includes(migratedMatter.id));
    const followups2 = store.listFollowupsForMatter(migratedMatter.id, true);
    assert.equal(followups2.length, 2, "newly accrued run[0] on already-migrated channel must be attached as followup, never dropped");
    assert.equal(followups2[1].text, "新增第三轮");
    const migratedAfter2 = store.background.task(migratedMatter.id);
    assert.ok((migratedAfter2.closedAt ?? 0) >= (migratedBefore2.closedAt ?? 0));
    assert.match(migratedAfter2.bossSummary ?? "", /共 3 轮记录/);
    // Pure idempotent re-run with zero new runs returns migratedCount: 0
    const res3 = store.migrateLegacyDirectChatsToArchivedMatters(Date.now() + 6000);
    assert.equal(res3.migratedCount, 0);

    // Channel with a currently running direct run must be skipped by both listUnmigratedLegacyDirectChannelIds & migrate
    const rRunning = store.begin({ requestId: "leg-running", text: "运行中", channelId: canonicalCh.id, agentId: dev.id }, "运行中");
    assert.equal(store.listUnmigratedLegacyDirectChannelIds().includes(canonicalCh.id), false);
    store.migrateLegacyDirectChatsToArchivedMatters(Date.now() + 2000);
    assert.equal(store.listFollowupsForMatter(migratedMatter.id, true).length, 2, "running direct run must not be migrated");
    store.finish(rRunning.id, "completed");
  } finally {
    engine.close();
    cleanup();
  }
});

test("Fix 2: isChiefOfStaffAgent avoids duplicate badges and independent verify matches 4-tier availability-aware recommendation", () => {
  // 1. isChiefOfStaffAgent: explicit secretaryAgentId suppresses builtin fallback on agent:general
  const general = { id: "agent:general", name: "通用助手", slug: "assistant", isSecretary: false };
  const customChief = { id: "agent:custom-chief", name: "新首席搭档", isSecretary: false };
  assert.equal(isChiefOfStaffAgent(general, customChief.id), false, "explicit secretaryAgentId must prevent duplicate chief badge on agent:general");
  assert.equal(isChiefOfStaffAgent(customChief, customChief.id), true);
  assert.equal(isChiefOfStaffAgent(general, undefined), true, "without secretaryAgentId, builtin fallback still works");

  // 2. selectSuggestedIndependentReviewer checks candidate provider availability
  const owner = { id: "ag-owner", name: "主责", runtimeProviderId: "codex" };
  const unavailAltPeer = { id: "ag-claude-off", name: "离线Claude", runtimeProviderId: "claude-code" };
  const availSamePeer = { id: "ag-same-ok", name: "同引擎同伴", runtimeProviderId: "codex" };
  const keylinePeer = { id: "ag-builtin", name: "内置搭档", runtimeProviderId: "" };

  // Unavailable alt-engine peer skipped -> falls through to available alt provider (Tier 2)
  assert.deepEqual(
    selectSuggestedIndependentReviewer(
      [owner, unavailAltPeer, availSamePeer],
      owner.id,
      [
        { id: "codex", available: true },
        { id: "claude-code", available: false },
        { id: "gemini-cli", available: true },
      ],
    ),
    { kind: "provider", providerId: "gemini-cli", crossEngine: true, sameAsOwner: true },
  );
  // No alt provider -> falls back to isolated clean read-only review on single workspace partner
  assert.deepEqual(
    selectSuggestedIndependentReviewer(
      [owner, unavailAltPeer, availSamePeer],
      owner.id,
      [{ id: "codex", available: true }],
    ),
    { kind: "agent", agentId: owner.id, providerId: "codex", crossEngine: false, sameAsOwner: true },
  );
  // Single-engine fallback returns owner when no alternate available engine provider exists
  assert.deepEqual(
    selectSuggestedIndependentReviewer(
      [owner, keylinePeer],
      owner.id,
      [{ id: "codex", available: true }],
    ),
    { kind: "agent", agentId: owner.id, providerId: "codex", crossEngine: false, sameAsOwner: true },
  );
  assert.deepEqual(
    selectSuggestedIndependentReviewer(
      [owner, keylinePeer],
      owner.id,
      [{ id: "codex", available: true }, { id: "keyline-ai", available: false }],
    ),
    { kind: "agent", agentId: owner.id, providerId: "codex", crossEngine: false, sameAsOwner: true },
  );

  // 3. Backend matter_independent_verify validation + stale saved config ignore + cross-engine auto parity
  const { store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const pCodex = store.workspace.upsertProvider({ id: "prov:codex", name: "Codex", kind: "cli_process", preset: "codex", command: "codex", available: true });
    const pClaudeOff = store.workspace.upsertProvider({ id: "prov:claude-off", name: "Claude Off", kind: "cli_process", preset: "claude", command: "claude", available: false });
    const pOpenCode = store.workspace.upsertProvider({ id: "prov:opencode", name: "OpenCode", kind: "cli_process", preset: "opencode", command: "opencode", available: true });
    const org = engine.handle("organization_upsert", { name: "可用性复核团队", mission: "测试" });
    const devOwner = engine.handle("agent_upsert", { orgId: org.id, name: "主责", description: "研发", runtimeProviderId: pCodex.id });
    const matter = engine.handle("matter_create", { orgId: org.id, title: "验证可用性", text: "交付代码", ownerAgentId: devOwner.id });

    // Explicit unavailable provider MUST throw clear Chinese error
    assert.throws(
      () => engine.handle("matter_independent_verify", { taskId: matter.task.id, reviewerProviderId: pClaudeOff.id }),
      /所选复核引擎当前不可用或未配置/,
    );
    assert.throws(
      () => engine.handle("matter_independent_verify", { taskId: matter.task.id, reviewerProviderId: "prov:nonexistent" }),
      /所选复核引擎当前不可用或未配置/,
    );

    // Stale/unavailable savedReviewCfg.reviewerProviderId is ignored; auto skips offline peer and picks Tier 2 (owner on available pOpenCode)
    engine.handle("workspace_review_settings_set", { reviewerProviderId: pClaudeOff.id });
    engine.handle("matter_independent_verify", { taskId: matter.task.id });
    const rev1 = store.listSubtasksForMatter(matter.task.id, true)
      .filter((s) => s.taskKind === "review")
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    assert.equal(rev1?.assigneeAgentId, devOwner.id);
    assert.equal(rev1?.runtimeProviderId, pOpenCode.id, "auto must skip unavailable peer and select available alt provider (Tier 2)");
  } finally {
    engine.close();
    cleanup();
  }
});

test("Fix 3: legacy migration restores multi-turn boss_instruction + attachments, excludes rewound/background_only, scopes by org, and preserves runTrace", () => {
  const { store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const orgA = engine.handle("organization_upsert", { name: "组织 A", mission: "A" });
    const orgB = engine.handle("organization_upsert", { name: "组织 B", mission: "B" });
    const devA = engine.handle("agent_upsert", { orgId: orgA.id, name: "搭档A", description: "A" });
    const devB = engine.handle("agent_upsert", { orgId: orgB.id, name: "搭档B", description: "B" });
    const chA = store.workspace.ensureAgentDirectChannel(devA);
    const chB = store.workspace.ensureAgentDirectChannel(devB);

    // Seed Turn 1 (with attachment) + Turn 2 (with attachment) + rewound Turn 3 + background_only Turn 4 in orgA
    const r1 = store.begin({
      requestId: "mig-a-1",
      text: "第一轮带附件",
      channelId: chA.id,
      agentId: devA.id,
      attachments: [{ name: "spec1.txt", mimeType: "text/plain", base64: Buffer.from("SPEC-1").toString("base64") }],
    }, "第一轮带附件");
    store.saveAssistant(r1.id, r1.assistantId, "第一轮回复");
    store.finish(r1.id, "completed");

    const r2 = store.begin({
      requestId: "mig-a-2",
      text: "第二轮追问带附件",
      channelId: chA.id,
      agentId: devA.id,
      attachments: [{ name: "spec2.txt", mimeType: "text/plain", base64: Buffer.from("SPEC-2").toString("base64") }],
    }, "第二轮追问带附件");
    store.saveAssistant(r2.id, r2.assistantId, "第二轮回复");
    store.finish(r2.id, "completed");

    const rRewound = store.begin({ requestId: "mig-a-rewound", text: "被撤回的轮次", channelId: chA.id, agentId: devA.id }, "被撤回的轮次");
    store.finish(rRewound.id, "completed");
    store.db.prepare("UPDATE runs SET rewound_at = ? WHERE id = ?").run(Date.now(), rRewound.id);

    const rBgOnly = store.begin({ requestId: "mig-a-bgonly", text: "仅后台轮次", channelId: chA.id, agentId: devA.id }, "仅后台轮次");
    store.finish(rBgOnly.id, "completed");
    store.db.prepare("UPDATE runs SET background_only = 1 WHERE id = ?").run(rBgOnly.id);

    // Seed a direct run in orgB (must stay untouched when migrating orgA)
    const rB = store.begin({ requestId: "mig-b-1", text: "组织B对话", channelId: chB.id, agentId: devB.id }, "组织B对话");
    store.saveAssistant(rB.id, rB.assistantId, "组织B回复");
    store.finish(rB.id, "completed");

    // A channel with ONLY rewound/bg_only runs must NOT appear in listUnmigratedLegacyDirectChannelIds
    const rewoundOnlyCh = store.workspace.createChannel({
      orgId: orgA.id,
      kind: "direct",
      title: "仅撤回频道",
      primaryAgentId: devA.id,
    });
    const rOnlyRewound = store.begin({ requestId: "mig-ro", text: "撤回", channelId: rewoundOnlyCh.id, agentId: devA.id }, "撤回");
    store.finish(rOnlyRewound.id, "completed");
    store.db.prepare("UPDATE runs SET rewound_at = ? WHERE id = ?").run(Date.now(), rOnlyRewound.id);
    assert.equal(store.listUnmigratedLegacyDirectChannelIds(orgA.id).includes(rewoundOnlyCh.id), false);

    // Migrate orgA ONLY
    const resA = engine.handle("workspace_migrate_legacy_chats", { orgId: orgA.id });
    assert.equal(resA.migratedCount, 1);
    assert.equal(store.listUnmigratedLegacyDirectChannelIds(orgB.id).includes(chB.id), true, "orgB channel must stay untouched");

    const matterId = resA.matterIds[0];
    const xray = store.getMatterXray(matterId);
    // Root Matter has Turn 1 attachment
    assert.deepEqual(xray.matter.task.attachmentIds, [r1.artifacts[0].id]);
    // Exactly 1 followup (Turn 2; rewound & background_only excluded!)
    const followups = store.listFollowupsForMatter(matterId, true);
    assert.equal(followups.length, 1);
    assert.equal(followups[0].text, "第二轮追问带附件");
    assert.deepEqual(followups[0].attachmentIds, [r2.artifacts[0].id]);

    // Turn 2 boss_instruction mail exists with followupTaskId, migratedFromRunId, and attachment!
    const bossMails = store.workspace.listMail({ rootTaskId: matterId, limit: 20 })
      .filter((m) => m.kind === "boss_instruction");
    assert.equal(bossMails.length, 1);
    assert.equal(bossMails[0].body, "第二轮追问带附件");
    assert.deepEqual(bossMails[0].artifactIds, [r2.artifacts[0].id]);
    assert.equal(bossMails[0].metadata.followupTaskId, followups[0].id);
    assert.equal(bossMails[0].metadata.migratedFromRunId, r2.id);

    // Xray exposes BOTH user input attachments in inputArtifacts!
    const inputIds = new Set(xray.inputArtifacts.map((a) => a.id));
    assert.ok(inputIds.has(r1.artifacts[0].id));
    assert.ok(inputIds.has(r2.artifacts[0].id));

    // runTrace on protected migrated channel still resolves cleanly by channelId!
    const trace = store.runTrace(r1.id, { channelId: chA.id });
    assert.ok(trace);
    assert.ok(Array.isArray(trace.tools));
  } finally {
    engine.close();
    cleanup();
  }
});

test("Fix 4: agent_set_secretary syncs primary partner channels cleanly under v32 single-partner mode and is in workspace-peers writes", () => {
  const { store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const org = engine.handle("organization_upsert", { name: "首席切换组织", mission: "测试" });
    const partner = engine.handle("agent_upsert", {
      orgId: org.id,
      name: "总伙伴",
      description: "首席",
      mcpPolicy: { memoryWrite: false, artifacts: true, team: true, partnerAdmin: true },
    });

    // Creating a second active partner in the same org is rejected under v32 single-partner mode
    assert.throws(
      () => engine.handle("agent_upsert", { orgId: org.id, name: "专精搭档", description: "研发" }),
      /唯一一位总伙伴/,
    );

    const synced = engine.handle("agent_set_secretary", { agentId: partner.id });
    assert.equal(synced.id, partner.id);
    assert.equal(synced.mcpPolicy.memoryWrite, false, "mcpPolicy fields must be preserved");
    assert.equal(store.workspace.resolveQuickActionAgent("translate", { orgId: org.id })?.id, partner.id);

    // WorkspacePeers writes allowlist includes agent_set_secretary
    const peersSrc = readFileSync(new URL("../../src/shared/workspace-peers.ts", import.meta.url), "utf8");
    assert.match(peersSrc, /"agent_set_secretary"/);
  } finally {
    engine.close();
    cleanup();
  }
});

test("Fix 5: projectAssignDisambiguation blocks custom/preference pollution, validates note, unblocks via matter_set_project, and guards ext:* channels", () => {
  const { store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const org = engine.handle("organization_upsert", { name: "消歧加固组织", mission: "测试" });
    const dirA = mkdtempSync(join(tmpdir(), "keyline-fix5-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "keyline-fix5-b-"));
    try {
      const p1 = engine.handle("project_upsert", {
        orgId: org.id, name: "AlphaCore", slug: "alpha-core",
        description: "桌面工作台与多引擎审批", instructions: "审批与多引擎逻辑", defaultCwd: dirA,
      });
      const p2 = engine.handle("project_upsert", {
        orgId: org.id, name: "AlphaCloud", slug: "alpha-cloud",
        description: "云端同步与多引擎审批", instructions: "审批与多引擎服务", defaultCwd: dirB,
      });
      const dev = engine.handle("agent_upsert", { orgId: org.id, name: "研发", description: "研发" });

      const m1 = engine.handle("matter_create", {
        orgId: org.id, projectId: "auto", title: "优化多引擎与审批逻辑", text: "调整多引擎与审批处理细节", ownerAgentId: dev.id,
      });
      const ap1 = store.workspace.listApprovals({ rootTaskId: m1.task.id, status: "pending" })[0];
      assert.ok(ap1);

      // 1. Presentation disables custom decision & remember preference
      const pres = extractApprovalDetailSummary(ap1);
      assert.equal(pres.supportsCustomDecision, false);
      assert.equal(pres.canRememberPreference, false);

      // 2. Approval resolve with status='approved' + empty or unrecognized note MUST throw and keep approval pending
      assert.throws(
        () => engine.handle("approval_resolve", { approvalId: ap1.id, status: "approved", note: "" }),
        /请选择一个归属项目/,
      );
      assert.throws(
        () => engine.handle("approval_resolve", { approvalId: ap1.id, status: "approved", note: "不存在的胡乱项目名" }),
        /请选择一个归属项目/,
      );
      assert.equal(store.workspace.getApproval(ap1.id).status, "pending");

      // 3. Approval resolve with note matching project slug/name succeeds AND ignores rememberPreference: true!
      const memCountBefore = store.memory.list().length;
      engine.handle("approval_resolve", {
        approvalId: ap1.id,
        status: "approved",
        note: "alpha-core",
        rememberPreference: true,
        preferenceText: "不应该被写入的偏好",
      });
      assert.equal(store.background.task(m1.task.id).projectId, p1.id);
      assert.equal(store.memory.list().length, memCountBefore, "projectAssignDisambiguation must NEVER write preference memory");

      // 4. matter_set_project resolves pending disambiguation, sets defaultCwd, clears needs_boss/awaiting_approval, and unblocks scheduling!
      const m2 = engine.handle("matter_create", {
        orgId: org.id, projectId: "auto", title: "优化多引擎与审批模块", text: "调整多引擎与审批处理流程", ownerAgentId: dev.id,
      });
      const ap2 = store.workspace.listApprovals({ rootTaskId: m2.task.id, status: "pending" })[0];
      assert.ok(ap2);
      assert.equal(engine.orchestrator.selectRunnableTasks().some((c) => c.task.id === m2.task.id), false);

      const updatedSummary = engine.handle("matter_set_project", { taskId: m2.task.id, projectId: p2.id });
      assert.equal(store.workspace.getApproval(ap2.id).status, "approved");
      assert.equal(updatedSummary.task.projectId, p2.id);
      assert.equal(updatedSummary.task.workspacePath, dirB);
      assert.notEqual(updatedSummary.matterPhase, "needs_boss");
      assert.notEqual(updatedSummary.interactionState, "awaiting_approval");
      assert.equal(updatedSummary.pendingDecisionCount, 0);
      assert.equal(
        engine.orchestrator.selectRunnableTasks().some((c) => c.task.id === m2.task.id),
        true,
        "matter_set_project must unblock paused Matter immediately",
      );

      // 5. Local matter_create ignores stale ext:* channelId and falls back to partner's local direct channel
      const extCh = store.workspace.createChannel({
        id: "ext:feishu:oc_stale_123",
        orgId: org.id,
        kind: "direct",
        title: "飞书外部群",
        primaryAgentId: dev.id,
      });
      const localMatter = engine.handle("matter_create", {
        orgId: org.id,
        channelId: extCh.id,
        title: "本地新建事项",
        text: "不要落进飞书外部频道",
        ownerAgentId: dev.id,
      });
      assert.ok(!localMatter.task.channelId.startsWith("ext:"), "local matter_create must never inherit stale ext:* channelId");
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  } finally {
    engine.close();
    cleanup();
  }
});

test("Fix 6: followup reviews appear in getMatterXray, non-git review includes 16K deliverable + artifacts manifest, and revise never fans out on @mentions", () => {
  const { store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const org = engine.handle("organization_upsert", { name: "复核上下文团队", mission: "测试" });
    const owner = engine.handle("agent_upsert", { orgId: org.id, name: "文案主编", description: "写作" });

    const matter = engine.handle("matter_create", {
      orgId: org.id, title: "行业白皮书撰写", text: "输出完整白皮书", ownerAgentId: owner.id,
    });

    // Complete root turn with > 3200 bytes (~12KB UTF-8, below 16KB cap) deliverable + produced PDF artifact
    const longDeliverable = "第一章节核心观点。".repeat(450) + "UNIQUE_END_MARKER_9876";
    const rootRun = store.begin({
      requestId: "r-non-git-root", text: "输出完整白皮书", channelId: matter.task.channelId, agentId: owner.id,
    }, "输出完整白皮书", matter.task.id);
    const pdfArt = store.putArtifact(rootRun.id, "whitepaper-v1.pdf", "application/pdf", Buffer.from("%PDF-1.4 demo"));
    store.saveAssistant(rootRun.id, rootRun.assistantId, longDeliverable);
    store.finish(rootRun.id, "completed", rootRun.assistantId, longDeliverable);

    // 1. dispatchMatterReview preserves > 3200 char deliverable (up to 16K) AND includes produced artifacts manifest!
    const dispatched = engine.orchestrator.dispatchMatterReview({
      rootTaskId: matter.task.id,
      reviewerAgentId: owner.id,
      requestedBy: "boss",
      readOnly: true,
      deferTick: true,
    });
    assert.match(dispatched.reviewTask.text, /UNIQUE_END_MARKER_9876/, "root deliverable beyond 3200 chars must be preserved up to 16000 chars");
    assert.match(dispatched.reviewTask.text, /whitepaper-v1\.pdf/);
    assert.match(dispatched.reviewTask.text, new RegExp(pdfArt.id));
    assert.match(dispatched.reviewTask.text, /artifact_read/);

    // 2. Followup review appears in getMatterXray.reviewsByTask AND matter_review_action("revise") routes directly to owner without @mention fanout!
    const followup = store.createBackgroundTask({
      orgId: org.id,
      requestId: "f-review-target",
      title: "补充章节",
      text: "补充章节",
      channelId: matter.task.channelId,
      parentTaskId: matter.task.id,
      rootTaskId: matter.task.id,
      assigneeAgentId: owner.id,
      taskKind: "followup",
    });
    const fReview = store.workspace.createReview({ taskId: followup.id, reviewerLabel: "Claude Code · sonnet-4" });
    store.workspace.decideReview(
      fReview.id,
      "changes_requested",
      `请核对 @设计师 和 @数据分析师 之前提到的数据口径`,
      [`@设计师 的图表与 @数据分析师 的数字不一致`],
    );

    const xray = store.getMatterXray(matter.task.id);
    assert.equal(xray.reviewsByTask[followup.id]?.length, 1, "getMatterXray must include reviews attached to followup tasks");
    assert.equal(xray.reviewsByTask[followup.id][0].id, fReview.id);

    const subtasksBefore = store.listSubtasksForMatter(matter.task.id, true).filter((s) => s.taskKind === "subtask").length;
    engine.handle("matter_review_action", { taskId: matter.task.id, reviewId: fReview.id, action: "revise" });
    const subtasksAfter = store.listSubtasksForMatter(matter.task.id, true).filter((s) => s.taskKind === "subtask").length;
    assert.equal(subtasksAfter, subtasksBefore, "revise must NOT fan out into subtasks even when review mentions 2+ @partners");
    const latestFollowup = store.listFollowupsForMatter(matter.task.id, true).sort((a, b) => b.createdAt - a.createdAt)[0];
    assert.equal(latestFollowup?.assigneeAgentId, owner.id, "revise must dispatch directly to Matter owner");
  } finally {
    engine.close();
    cleanup();
  }
});

test("Fix 7: normalized memory key lookup, clean rollback preserving source/temporality, json_valid guard, and receipt ID identity", () => {
  // 1. Receipt ID identity allows re-learning the same (scope, key) after undoing an older receipt
  const oldUndone = { id: "rcpt-1", scope: "global", key: "tone", summary: "concise", createdAt: 100, undone: true };
  const newLearned = { id: "rcpt-2", scope: "global", key: "tone", summary: "concise v2", createdAt: 200, undone: false };
  assert.notEqual(learningReceiptIdentity(oldUndone), learningReceiptIdentity(newLearned));
  const merged = mergeLearningReceipts([oldUndone], [newLearned]);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((r) => r.id === "rcpt-1")?.undone, true);
  assert.equal(merged.find((r) => r.id === "rcpt-2")?.undone, false);

  const { store, cleanup } = makeTempStore();
  const customEvents = [];
  const engine = new AgentEngine(store, async () => ({}), () => {}, (ev, payload) => {
    customEvents.push({ ev, payload });
  });
  try {
    const dev = engine.handle("agent_upsert", { name: "规范研发", description: "研发", memoryMode: "private_only" });
    const matter = engine.handle("matter_create", { title: "记忆回滚测试", text: "写代码", ownerAgentId: dev.id });
    const scope = "global";

    // Pre-existing memory stored with uppercase key, source='agent:dev', temporality='ongoing'
    store.changeMemory({
      operation: "save",
      scope,
      key: "PREF_REPLY_STYLE",
      value: "旧风格：详细说明每一步",
      source: "agent:dev",
      temporality: "ongoing",
    });

    // Inject a malformed non-JSON metadata_json row in agent_mailbox to verify json_valid() guard never throws!
    store.db.prepare(`INSERT INTO agent_mailbox (
      id, channel_id, task_id, root_task_id, kind, subject, body, artifact_ids_json, metadata_json, hop_count, created_at
    ) VALUES (?, ?, ?, ?, 'status', 'corrupt', 'corrupt', '[]', '{not valid json', 0, ?)`).run(
      "mail-corrupt-json",
      matter.task.channelId,
      matter.task.id,
      matter.task.id,
      Date.now(),
    );

    // Overwrite via approval learning using lowercase normalized key ("pref_reply_style")
    const ap = engine.orchestrator.createDetachedApproval({
      channelId: matter.task.channelId,
      taskId: matter.task.id,
      rootTaskId: matter.task.id,
      agentId: dev.id,
      actionKind: "owner_escalation",
      title: "确认回复风格",
      summary: "选择回复风格",
      options: [{ id: "opt-concise", label: "极简结论" }],
      detail: { preferenceKey: "pref_reply_style" },
    });
    engine.handle("approval_resolve", {
      approvalId: ap.id,
      status: "approved",
      chosenOptionId: "opt-concise",
      rememberPreference: true,
      preferenceText: "新风格：极简结论优先",
    });

    const receiptEvent = customEvents.find((e) => e.ev === "learning-receipt");
    assert.ok(receiptEvent);
    assert.equal(
      receiptEvent.payload.previousValue,
      "旧风格：详细说明每一步",
      "normalized key lookup must find previousValue despite key casing mismatch",
    );

    // findLearningReceipt & undo succeed despite corrupt JSON row in agent_mailbox!
    const found = store.findLearningReceipt(scope, "pref_reply_style", receiptEvent.payload.id);
    assert.ok(found);
    const undoRes = engine.handle("memory_undo_learning_receipt", {
      scope,
      key: "pref_reply_style",
      receiptId: receiptEvent.payload.id,
    });
    assert.equal(undoRes.restored, true);

    // Verify clean rollback: undone version marked corrected=1 and restored version keeps original source & temporality!
    const item = store.memory.item(scope, "pref_reply_style");
    const versions = store.memory.timeline(item.id);
    assert.equal(versions[0].value, "旧风格：详细说明每一步");
    assert.equal(versions[0].source, "agent:dev", "restored version must preserve original source, not stamp 'user'");
    assert.equal(versions[0].temporality, "ongoing", "restored version must preserve original temporality");
    assert.equal(versions[1].corrected, 1, "undone learning version must be marked corrected = 1");
  } finally {
    engine.close();
    cleanup();
  }
});

test("Fix 8: $skill matches unspaced Chinese prompts, blocks untrusted external unbound access, emits skill_read hint, and restores across broker restart", async () => {
  const { dir, store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
  });
  try {
    store.skills.import([
      "---",
      "name: my-skill",
      "description: Private poster skill",
      "---",
      "",
      "# Private Poster Guide",
      "Top secret brand instructions.",
    ].join("\n"), true);

    // 1. Unspaced Chinese prompt matches $my-skill; partial ASCII identifiers do NOT match
    const skills = [{ id: "my-skill" }];
    assert.deepEqual(engine.extractExplicitlyInvokedSkillIds(skills, "请用$my-skill生成海报"), ["my-skill"]);
    assert.deepEqual(engine.extractExplicitlyInvokedSkillIds(skills, "foo$my-skill"), []);
    assert.deepEqual(engine.extractExplicitlyInvokedSkillIds(skills, "$my-skill-extra"), []);

    // 2. buildExplicitlyInvokedSkillsPrompt emits explicit skill_read(id="...") hint for matched unbound skills
    const promptBlocks = engine.buildExplicitlyInvokedSkillsPrompt(
      [],
      "请用$my-skill生成海报",
      true,
      [{ id: "my-skill", name: "my-skill" }],
    );
    assert.equal(promptBlocks.length, 1);
    assert.match(promptBlocks[0], /skill_read\(id="my-skill"\)/);

    // 3. Untrusted external chat CANNOT read private unbound skill even if explicitSkillIds is present on grant
    const specialist = store.workspace.upsertAgent({
      name: "外部客服",
      description: "客服",
      skillIds: [],
    });
    const runExt = store.begin({ requestId: "ext-skill-guard", text: "请用$my-skill", channelId: DEFAULT_CHANNEL_ID, agentId: specialist.id }, "请用$my-skill");
    const extIssued = await bridge.issueToken({
      runId: runExt.id,
      channelId: DEFAULT_CHANNEL_ID,
      agentId: specialist.id,
      role: "worker",
      agent: specialist,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "untrusted_external",
      explicitSkillIds: ["my-skill"],
    });
    const callMcp = async (url, token, name, args) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return res.json();
    };
    const extRead = await callMcp(extIssued.url, extIssued.token, "skill_read", { id: "my-skill" });
    assert.ok(extRead.error, "untrusted external chat must NOT read private unbound skill via $skill");
    assert.match(extRead.error.message, /未授权/);

    // 4. Broker restoreRunGrant preserves explicitSkillIds on owner grant after daemon restart!
    const runOwner = store.begin({ requestId: "broker-skill-restore", text: "请用$my-skill生成海报", channelId: DEFAULT_CHANNEL_ID, agentId: specialist.id }, "请用$my-skill生成海报");
    const restoredToken = "abcdef0123456789abcdef0123456789abcdef0123456789";
    const restoredUrl = await bridge.restoreRunGrant({
      token: restoredToken,
      runId: runOwner.id,
      channelId: DEFAULT_CHANNEL_ID,
      agentId: specialist.id,
      role: "leader",
      agent: specialist,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "owner",
      explicitSkillIds: ["my-skill"],
    });
    const restoredRead = await callMcp(restoredUrl, restoredToken, "skill_read", { id: "my-skill" });
    assert.ok(!restoredRead.error, restoredRead.error?.message);
    assert.match(JSON.parse(restoredRead.result.content[0].text).content, /Private Poster Guide/);
  } finally {
    await bridge.close();
    engine.close();
    cleanup();
  }
});

test("directory write lock excludes unbound scheduled patrols & isolated worktrees, and surfaces workspaceLockBlocker without fake switching", () => {
  const { store, cleanup } = makeTempStore();
  const engine = new AgentEngine(store, async () => ({}), () => {});
  const sharedParentDir = mkdtempSync(join(tmpdir(), "keyline-space-parent-"));
  const gitRepoDir = mkdtempSync(join(tmpdir(), "keyline-space-git-"));
  const isolatedWorkDir = mkdtempSync(join(tmpdir(), "keyline-isolated-run-"));
  try {
    mkdirSync(join(gitRepoDir, ".git"), { recursive: true });
    const org = engine.handle("organization_upsert", { name: "锁粒度回归组织", mission: "测试目录锁与切换态" });
    const partner = engine.handle("agent_upsert", { orgId: org.id, name: "幕僚长", description: "主力伙伴" });

    // 1. Space bound to a non-git parent directory: an unbound scheduled patrol running in this Space
    //    must NOT block interactive Matters in the same Space.
    const parentSpace = engine.handle("project_upsert", {
      orgId: org.id,
      name: "superun",
      defaultCwd: sharedParentDir,
    });
    const patrolRoot = store.background.createTask({
      orgId: org.id,
      projectId: parentSpace.id,
      assigneeAgentId: partner.id,
      requestId: "schedule:patrol-1:1700000000000",
      title: "superun 每日双站会话巡检与问题归档",
      text: "执行巡检",
      channelId: DEFAULT_CHANNEL_ID,
      workspaceMode: "isolated_dir",
      executionSafetyMode: "auto_approve",
    }, Date.now(), { id: "patrol-1", at: Date.now() });
    const patrolRootRun = store.begin({
      requestId: "run-patrol-root",
      text: "执行巡检",
      channelId: DEFAULT_CHANNEL_ID,
      agentId: partner.id,
    }, "执行巡检", patrolRoot.id);
    store.finish(patrolRootRun.id, "completed");

    const patrolWake = store.createBackgroundTask({
      orgId: org.id,
      projectId: parentSpace.id,
      assigneeAgentId: partner.id,
      requestId: "async-wakeup:aw_1:1",
      title: "监听超时唤醒：superun 每日双站会话巡检与问题归档",
      text: "巡检唤醒",
      channelId: DEFAULT_CHANNEL_ID,
      parentTaskId: patrolRoot.id,
      rootTaskId: patrolRoot.id,
      taskKind: "followup",
      workspaceMode: "isolated_dir",
      executionSafetyMode: "auto_approve",
    });
    const patrolWakeRun = store.begin({
      requestId: "run-patrol-wake",
      text: "巡检唤醒",
      channelId: DEFAULT_CHANNEL_ID,
      agentId: partner.id,
    }, "巡检唤醒", patrolWake.id);
    store.setRunWorkspacePath(patrolWakeRun.id, sharedParentDir);

    const interactiveMatter = engine.handle("matter_create", {
      orgId: org.id,
      projectId: parentSpace.id,
      title: "推送 MR !2792",
      text: "请推送提交到 MR !2792",
      ownerAgentId: partner.id,
    });
    const runnableWithPatrol = engine.orchestrator.selectRunnableTasks();
    assert.equal(
      runnableWithPatrol.some((r) => r.task.id === interactiveMatter.task.id),
      true,
      "unbound scheduled patrol must NOT hold a Space-wide directory lock blocking interactive conversations",
    );
    store.finish(patrolWakeRun.id, "completed");

    // 2. Two interactive Matters on the SAME non-git parentSpace DO serialize cleanly,
    //    AND Matter B exposes workspaceLockBlocker + never gets stuck in fake `switching: true`!
    const matterA = interactiveMatter;
    const matterB = engine.handle("matter_create", {
      orgId: org.id,
      projectId: parentSpace.id,
      title: "另一条同目录代码任务",
      text: "修改公共模块",
      ownerAgentId: partner.id,
    });
    // Complete Matter B's root so we can test a queued followup + matter_prioritize_followup
    const bRootRun = store.begin({
      requestId: "run-b-root",
      text: "修改公共模块",
      channelId: matterB.task.channelId,
      agentId: partner.id,
    }, "修改公共模块", matterB.task.id);
    store.finish(bRootRun.id, "completed");

    // Matter A is actively running directly in sharedParentDir
    const aRun = store.begin({
      requestId: "run-a-active",
      text: "推送 MR !2792",
      channelId: matterA.task.channelId,
      agentId: partner.id,
    }, "推送 MR !2792", matterA.task.id);
    store.setRunWorkspacePath(aRun.id, sharedParentDir);

    // Queue a followup on Matter B while Matter A holds the shared non-git dir lock
    engine.handle("matter_instruct", {
      taskId: matterB.task.id,
      instruction: "继续补推代码",
      deliveryMode: "queue",
    });
    const bFollowup = store.background.listFollowupsForMatter(matterB.task.id).at(-1);
    assert.ok(bFollowup);
    assert.equal(
      engine.orchestrator.selectRunnableTasks().some((r) => r.task.id === bFollowup.id),
      false,
      "interactive Matter B must wait while interactive Matter A mutates the same non-git directory",
    );

    const blockedXray = engine.handle("matter_xray", { taskId: matterB.task.id });
    assert.equal(blockedXray.workspaceLockBlocker?.rootTaskId, matterA.task.id);
    assert.equal(blockedXray.workspaceLockBlocker?.title, "推送 MR !2792");
    assert.equal(blockedXray.workspaceLockBlocker?.workspacePath, resolve(sharedParentDir));

    // Clicking prioritize ("直接发送") while blocked externally MUST NOT leave switching=true stuck!
    const prioritizedBlockedXray = engine.handle("matter_prioritize_followup", { taskId: bFollowup.id });
    const prioritizedEv = prioritizedBlockedXray.timeline.find((ev) => ev.kind === "followup" && ev.taskId === bFollowup.id);
    assert.equal(prioritizedEv?.metadata?.switching, undefined, "externally locked followup must NEVER be marked switching=true");
    assert.equal(prioritizedBlockedXray.workspaceLockBlocker?.rootTaskId, matterA.task.id);
    assert.match(prioritizedBlockedXray.matter.bossSummary ?? "", /推送 MR !2792/);

    const blockedNav = engine.handle("matter_navigation", { taskId: matterB.task.id });
    const navEv = blockedNav.timeline.find((ev) => ev.kind === "followup" && ev.taskId === bFollowup.id);
    assert.equal(navEv?.metadata?.switching, undefined, "matter_navigation must also not mark externally locked followup as switching");

    // 3. When Matter A's run actually executes in a separate isolated directory (e.g. snapshot/worktree),
    //    Matter B is immediately unblocked!
    store.setRunWorkspacePath(aRun.id, isolatedWorkDir);
    assert.equal(
      engine.orchestrator.selectRunnableTasks().some((r) => r.task.id === bFollowup.id),
      true,
      "running task in a distinct isolated directory must not block project.defaultCwd",
    );
    const unblockedXray = engine.handle("matter_xray", { taskId: matterB.task.id });
    assert.equal(unblockedXray.workspaceLockBlocker, undefined);
    store.finish(aRun.id, "completed");

    // 4. Two interactive Matters in a Git repository under isolated_dir run concurrently
    //    (each gets its own detached worktree in prepareExecutionWorkspace).
    const gitSpace = engine.handle("project_upsert", {
      orgId: org.id,
      name: "KeylineRepo",
      defaultCwd: gitRepoDir,
    });
    const gitM1 = engine.handle("matter_create", {
      orgId: org.id,
      projectId: gitSpace.id,
      title: "Git 任务 1",
      text: "修改文件 A",
      ownerAgentId: partner.id,
    });
    const gitM2 = engine.handle("matter_create", {
      orgId: org.id,
      projectId: gitSpace.id,
      title: "Git 任务 2",
      text: "修改文件 B",
      ownerAgentId: partner.id,
    });
    const gitRun1 = store.begin({
      requestId: "run-git-1",
      text: "修改文件 A",
      channelId: gitM1.task.channelId,
      agentId: partner.id,
    }, "修改文件 A", gitM1.task.id);
    assert.equal(
      engine.orchestrator.selectRunnableTasks().some((r) => r.task.id === gitM2.task.id),
      true,
      "Git repository Matters under isolated_dir must run in parallel using separate worktrees",
    );
    store.finish(gitRun1.id, "completed");
  } finally {
    rmSync(sharedParentDir, { recursive: true, force: true });
    rmSync(gitRepoDir, { recursive: true, force: true });
    rmSync(isolatedWorkDir, { recursive: true, force: true });
    engine.close();
    cleanup();
  }
});
