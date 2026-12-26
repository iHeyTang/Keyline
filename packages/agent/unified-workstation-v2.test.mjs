import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const reviewer = store.workspace.upsertAgent({
      id: "agent:reviewer",
      name: "审校官",
      description: "独立审校",
      systemPrompt: "严格审校",
      runtimeProviderId: UNBOUND_RUNTIME_PROVIDER_ID,
    });
    const matter = store.createBackgroundTask({
      requestId: "req-root",
      title: "Root Matter",
      text: "Root",
      channelId: DEFAULT_CHANNEL_ID,
      ownerAgentId: DEFAULT_AGENT_ID,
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
      reviewerAgentId: reviewer.id,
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

    const review = store.workspace.createReview({ taskId: step1.id, reviewerAgentId: reviewer.id });
    assert.equal(store.workspace.areDependenciesMet(step2.id), false);

    store.workspace.decideReview(review.id, "changes_requested", "Need fixes", ["Bug A"]);
    assert.equal(store.workspace.areDependenciesMet(step2.id), false);

    const review2 = store.workspace.createReview({ taskId: step1.id, reviewerAgentId: reviewer.id });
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
  assert.equal(plan.entries[0]?.scope, "agent");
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
    assert.equal(LATEST_LOCAL_SCHEMA_VERSION, 30);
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
      const qa = engine.handle("agent_upsert", {
        orgId: org.id,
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
        ownerAgentId: qa.id,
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
    // 1. private_only forces scope='agent' and mcpPolicy.memoryWrite=false skips curation
    const privPlan = parseSpecialistMemoryPlan(
      JSON.stringify({ skip: false, entries: [{ scope: "global", key: "语言", value: "始终用简洁中文回复" }] }),
      { agent: { id: "agent:priv", name: "私密伙伴", description: "测试", isSecretary: false, memoryMode: "private_only" } },
    );
    assert.equal(privPlan.entries[0]?.scope, "agent");

    const blockedPlan = await curateSpecialistMemory(
      {
        agent: { id: "agent:nomem", name: "禁写伙伴", description: "测试", isSecretary: false, memoryMode: "shared_global", mcpPolicy: { memoryWrite: false } },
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
    const scope = `agent:${dev.id}`;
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
    const reviewer = engine.handle("agent_upsert", { orgId: org.id, name: "独立审校", description: "审校", runtimeProviderId: pClaude.id });

    const matter = engine.handle("matter_create", { orgId: org.id, title: "多轮复核事项", text: "交付代码", ownerAgentId: owner.id });

    // 1. DAG markSkipped unblocks downstream task even when skipped task had a reviewerAgentId!
    const step1 = store.createBackgroundTask({
      orgId: org.id, requestId: "dag-skip-1", title: "步骤1", text: "步骤1",
      channelId: matter.task.channelId, parentTaskId: matter.task.id, rootTaskId: matter.task.id,
      assigneeAgentId: owner.id, reviewerAgentId: reviewer.id, taskKind: "subtask",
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
      assigneeAgentId: reviewer.id, taskKind: "review",
    });
    const revRun1 = store.begin({ requestId: "rr-1", text: "复核1", channelId: matter.task.channelId, agentId: reviewer.id }, "复核1", revSub1.id);
    store.finish(revRun1.id, "completed");
    const revRec1 = store.workspace.createReview({ taskId: matter.task.id, reviewerAgentId: reviewer.id, reviewRunId: revRun1.id });
    store.workspace.decideReview(revRec1.id, "changes_requested", "第一轮发现问题", ["Bug 1"]);

    const revSub2 = store.createBackgroundTask({
      orgId: org.id, requestId: "indep-rev-2", title: "第二轮复核", text: "复核2",
      channelId: matter.task.channelId, parentTaskId: matter.task.id, rootTaskId: matter.task.id,
      assigneeAgentId: reviewer.id, taskKind: "review",
    });
    const revRun2 = store.begin({ requestId: "rr-2", text: "复核2", channelId: matter.task.channelId, agentId: reviewer.id }, "复核2", revSub2.id);
    store.finish(revRun2.id, "completed");
    const revRec2 = store.workspace.createReview({ taskId: matter.task.id, reviewerAgentId: reviewer.id, reviewRunId: revRun2.id });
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

    // 4. matter_independent_verify with explicit reviewerProviderId without reviewerAgentId uses ownerAgentId
    const verifyRes = engine.handle("matter_independent_verify", {
      taskId: matter.task.id,
      reviewerProviderId: pClaude.id,
    });
    const dispatchedRevTask = store.listSubtasksForMatter(matter.task.id, true)
      .filter((s) => s.taskKind === "review")
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    assert.equal(dispatchedRevTask?.assigneeAgentId, owner.id, "explicit reviewerProviderId without reviewerAgentId must keep ownerAgentId");
    assert.equal(dispatchedRevTask?.runtimeProviderId, pClaude.id);
    assert.ok(verifyRes);

    // 5. Saved review config respects reviewerProviderId even when reviewerAgentId is also saved
    engine.handle("workspace_review_settings_set", {
      reviewerAgentId: reviewer.id,
      reviewerProviderId: pCodex.id,
    });
    engine.handle("matter_independent_verify", { taskId: matter.task.id });
    const dispatchedSaved = store.listSubtasksForMatter(matter.task.id, true)
      .filter((s) => s.taskKind === "review")
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    assert.equal(dispatchedSaved?.assigneeAgentId, reviewer.id);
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

    // Accrue ONE MORE run on the same canonical channel and migrate again -> runs[0] must NOT be dropped!
    const r3 = store.begin({ requestId: "leg-3", text: "新增第三轮", channelId: canonicalCh.id, agentId: dev.id }, "新增第三轮");
    store.saveAssistant(r3.id, r3.assistantId, "回复3");
    store.finish(r3.id, "completed");
    const res2 = store.migrateLegacyDirectChatsToArchivedMatters(Date.now() + 1000);
    assert.equal(res2.migratedCount, 0);
    const followups2 = store.listFollowupsForMatter(migratedMatter.id, true);
    assert.equal(followups2.length, 2, "newly accrued run[0] on already-migrated channel must be attached as followup, never dropped");
    assert.equal(followups2[1].text, "新增第三轮");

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
