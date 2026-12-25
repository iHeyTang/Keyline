import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
