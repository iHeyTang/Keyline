import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { buildKeylineDeepLink } from "../../scripts/keyline-cli.mjs";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { DEFAULT_MCP_POLICY } from "./workspace-store-mappers.ts";

test("usage_analytics_summary aggregates tokens, costs, providers, agents, and projects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-usage-test-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const org = store.workspace.upsertOrganization({ name: "增长团队" });
    const project = store.workspace.upsertProject({ orgId: org.id, name: "增长实验项目", color: "#3b82f6" });
    const agent = store.workspace.upsertAgent({ orgId: org.id, name: "数据分析伙伴", systemPrompt: "分析数据" });
    const task = store.createBackgroundTask({
      requestId: "usage-task-1",
      projectId: project.id,
      title: "季度复盘",
      text: "汇总数据",
    });

    const now = Date.now();
    store.workspace.recordUsageLedger({
      rootTaskId: task.id,
      agentId: agent.id,
      providerId: "claude-code",
      inputTokens: 1200,
      outputTokens: 800,
      estimatedCostUsd: 0.15,
      durationMs: 4200,
    }, now);
    store.workspace.recordUsageLedger({
      rootTaskId: task.id,
      agentId: agent.id,
      providerId: "codex-cli",
      inputTokens: 3000,
      outputTokens: 1000,
      estimatedCostUsd: 0.25,
      durationMs: 6800,
    }, now);

    const summary = await engine.handle("usage_analytics_summary", { days: 30 });
    assert.equal(summary.totals.runs, 2);
    assert.equal(summary.totals.inputTokens, 4200);
    assert.equal(summary.totals.outputTokens, 1800);
    assert.ok(Math.abs(summary.totals.estimatedCostUsd - 0.4) < 1e-6);
    assert.equal(summary.byProvider.length, 2);
    assert.equal(summary.byAgent.length, 1);
    assert.equal(summary.byAgent[0].name, "数据分析伙伴");
    assert.equal(summary.byProject.some((p) => p.projectId === project.id && p.name === "增长实验项目"), true);
    assert.ok(summary.byDay.length >= 1);

    // Insert an older record (> 48h ago) and verify days=1 excludes it and produces 24 continuous hourly buckets
    store.workspace.recordUsageLedger({
      rootTaskId: task.id,
      agentId: agent.id,
      providerId: "claude-code",
      inputTokens: 9999,
      outputTokens: 1111,
      estimatedCostUsd: 0.99,
      durationMs: 1000,
    }, now - 48 * 60 * 60 * 1000);
    const daySummary = await engine.handle("usage_analytics_summary", { days: 1 });
    assert.equal(daySummary.days, 1);
    assert.equal(daySummary.totals.runs, 2);
    assert.equal(daySummary.totals.inputTokens, 4200);
    assert.equal(daySummary.byHour.length, 24);
    assert.equal(
      daySummary.byHour.reduce((sum, h) => sum + h.runs, 0),
      2,
    );
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usage_analytics_summary counts reported cache reads and writes independently, including zero", async t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-usage-cache-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  onCleanup(() => engine.close());
  const summary = days => engine.handle("usage_analytics_summary", { days });
  const now = Date.now();
  store.workspace.recordUsageLedger({ inputTokens: 400, cachedInputTokens: 300, cacheWriteTokens: 20 }, now - 48 * 3600_000);
  store.workspace.recordUsageLedger({ inputTokens: 100 }, now);
  const unknown = (await summary(1)).totals;
  assert.equal(unknown.runs, 1);
  for (const field of ["cachedInputTokens", "cacheReadReportedRuns", "cacheWriteTokens", "cacheWriteReportedRuns"]) {
    assert.equal(Object.hasOwn(unknown, field), false, field);
  }

  store.workspace.recordUsageLedger({ inputTokens: 200, cachedInputTokens: 0 }, now);
  const zero = (await summary(1)).totals;
  assert.equal(zero.cachedInputTokens, 0);
  assert.equal(zero.cacheReadReportedRuns, 1);
  assert.equal(zero.cacheWriteTokens, undefined);
  assert.equal(zero.cacheWriteReportedRuns, undefined);

  store.workspace.recordUsageLedger({ inputTokens: 300, cachedInputTokens: 250, cacheWriteTokens: 30 }, now);
  const mixed = (await summary(30)).totals;
  assert.equal(mixed.runs, 4);
  assert.equal(mixed.inputTokens, 1000);
  assert.equal(mixed.cachedInputTokens, 550);
  assert.equal(mixed.cacheReadInputTokens, 900);
  assert.equal(mixed.cacheReadReportedRuns, 3);
  assert.equal(mixed.cacheWriteTokens, 50);
  assert.equal(mixed.cacheWriteReportedRuns, 2);

  // Separate-accounting engines (AGY/Claude) include cache reads/writes in normalized input totals even when cached <= input
  store.workspace.recordUsageLedger({
    providerId: "rt:agy",
    inputTokens: 195_454,
    cachedInputTokens: 190_817,
    cacheWriteTokens: 0,
    outputTokens: 2_895,
  }, now);
  store.workspace.recordUsageLedger({
    providerId: "rt:agy",
    inputTokens: 88_451,
    cachedInputTokens: 303_329,
    cacheWriteTokens: 0,
    outputTokens: 6_407,
  }, now);
  store.workspace.recordUsageLedger({
    providerId: "rt:codex",
    inputTokens: 100_000,
    cachedInputTokens: 90_000,
    cacheWriteTokens: 0,
    outputTokens: 1_000,
  }, now);
  const withEngines = await summary(30);
  const byProvider = Object.fromEntries(withEngines.byProvider.map((p) => [p.providerId, p]));
  assert.equal(byProvider["rt:agy"].inputTokens, (195_454 + 190_817) + (88_451 + 303_329));
  assert.equal(byProvider["rt:codex"].inputTokens, 100_000);
  assert.equal(withEngines.totals.cacheReadInputTokens, 900 + 386_271 + 391_780 + 100_000);
});

test("workspace backup exports sanitized bundle (strips secrets) and restores cleanly into a fresh workspace", async () => {
  const srcDir = mkdtempSync(join(tmpdir(), "keyline-bak-src-"));
  const dstDir = mkdtempSync(join(tmpdir(), "keyline-bak-dst-"));
  const srcStore = new AgentStore(srcDir);
  const srcEngine = new AgentEngine(srcStore, async () => ({ output: null }), () => {});
  const dstStore = new AgentStore(dstDir);
  const dstEngine = new AgentEngine(dstStore, async () => ({ output: null }), () => {});

  try {
    const srcOrg = srcStore.workspace.upsertOrganization({ name: "研发中心" });
    const proj = srcStore.workspace.upsertProject({
      orgId: srcOrg.id,
      name: "移动端重构",
      description: "iOS & Android",
      instructions: "优先写单元测试",
      referencePaths: ["/tmp/spec"],
      color: "#10b981",
    });
    srcStore.workspace.upsertAgent({
      orgId: srcOrg.id,
      name: "迁移测试伙伴",
      roleTitle: "架构师",
      systemPrompt: "负责评审设计",
      runtimeOverride: {
        model: "sonnet-4",
        apiKey: "sk-super-secret-do-not-export",
        authToken: "tok-secret-123",
      },
    });
    srcStore.workspace.upsertQuickAction({
      title: "接口变更审查",
      kind: "agent_prompt",
      slashSlug: "api-diff",
      promptTemplate: "审查 {{分支}} 的接口变化",
      defaultMode: "task",
    });
    await srcEngine.handle("micro_tool_publish", {
      slug: "hello-migrated-tool",
      title: "迁移测试工具",
      description: "测试工具迁移",
      inputSchema: { type: "object", properties: {} },
      permissions: [],
      code: "export default async function run() { return { ok: true }; }",
    });
    await srcEngine.handle("schedule_create", {
      requestId: "bak-sched-1",
      projectId: proj.id,
      title: "每日健康检查",
      text: "检查服务",
      startsAt: Date.now() + 7_200_000,
      timeZone: "Asia/Shanghai",
      cadence: "daily",
      toolGateMode: "on_change",
    });

    const exported = await srcEngine.handle("workspace_backup_export", {});
    assert.ok(exported.filename.startsWith("keyline-backup-"));
    assert.equal(exported.json.includes("sk-super-secret-do-not-export"), false);
    assert.equal(exported.json.includes("tok-secret-123"), false);
    assert.equal(exported.json.includes("sonnet-4"), true);

    const preview = await dstEngine.handle("workspace_backup_inspect", { json: exported.json });
    assert.equal(preview.redactedSecrets, true);
    assert.ok(preview.counts.projects >= 1);
    assert.ok(preview.counts.playbooks >= 1);
    assert.ok(preview.counts.microTools >= 1);

    const firstRestore = await dstEngine.handle("workspace_backup_restore", { json: exported.json });
    assert.equal(firstRestore.restored.projects, 1);
    assert.ok(firstRestore.restored.agents >= 1);
    assert.equal(firstRestore.restored.playbooks, 1);
    assert.equal(firstRestore.restored.microTools, 1);
    assert.equal(firstRestore.restored.schedules, 1);

    const restoredProjects = dstStore.workspace.listProjects();
    const restoredProj = restoredProjects.find((p) => p.name === "移动端重构");
    assert.ok(restoredProj);
    assert.equal(restoredProj.instructions, "优先写单元测试");

    // Second restore should be idempotent (zero duplicate creations)
    const secondRestore = await dstEngine.handle("workspace_backup_restore", { json: exported.json });
    assert.equal(secondRestore.restored.projects, 0);
    assert.equal(secondRestore.restored.playbooks, 0);
    assert.equal(secondRestore.restored.microTools, 0);
    assert.equal(secondRestore.restored.schedules, 0);
  } finally {
    await srcEngine.close();
    await dstEngine.close();
    srcStore.close();
    dstStore.close();
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(dstDir, { recursive: true, force: true });
  }
});

test("scripts/keyline-cli.mjs constructs valid keyline:// deep links", () => {
  const t = buildKeylineDeepLink(["task", "巡检", "日志", "--project", "p1", "--print-url"]);
  assert.equal(t.printOnly, true);
  assert.equal(t.url.startsWith("keyline://task?"), true);
  const tUrl = new URL(t.url);
  assert.equal(tUrl.searchParams.get("text"), "巡检 日志");
  assert.equal(tUrl.searchParams.get("project"), "p1");

  const r = buildKeylineDeepLink(["run", "/daily-brief", "--param", "topic=研发"]);
  const rUrl = new URL(r.url);
  assert.equal(rUrl.hostname, "run");
  assert.equal(rUrl.searchParams.get("playbook"), "daily-brief");
  assert.equal(rUrl.searchParams.get("param_topic"), "研发");

  const o = buildKeylineDeepLink(["open", "settings", "--settings-page", "usage"]);
  const oUrl = new URL(o.url);
  assert.equal(oUrl.hostname, "open");
  assert.equal(oUrl.searchParams.get("section"), "settings");
  assert.equal(oUrl.searchParams.get("settingsPage"), "usage");
});

test("usage_analytics_summary includes subagentRouting telemetry, todayOnly local boundary, and opt-out flag", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-usage-subagent-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  onCleanup(() => engine.close());

  // Freeze a deterministic local midday timestamp to avoid midnight flake.
  const fixedDate = new Date(2026, 5, 15, 14, 30, 0, 0);
  const now = fixedDate.getTime();
  const startOfToday = new Date(2026, 5, 15, 0, 0, 0, 0).getTime();
  const yesterdayLate = startOfToday - 60_000; // 23:59 yesterday (within rolling 24h, outside todayOnly)
  const todaySample = startOfToday + 10 * 60 * 60 * 1000; // 10:00 today
  const futureSample = now + 24 * 60 * 60 * 1000; // future timestamp should be excluded by upper bound

  // Usage ledger entries: one yesterday, one today, one future
  store.workspace.recordUsageLedger({
    providerId: "claude-code",
    inputTokens: 5000,
    outputTokens: 1000,
    estimatedCostUsd: 0.5,
    durationMs: 2000,
  }, yesterdayLate);
  store.workspace.recordUsageLedger({
    providerId: "claude-code",
    inputTokens: 2000,
    outputTokens: 400,
    cachedInputTokens: 1200,
    estimatedCostUsd: 0.12,
    durationMs: 1500,
  }, todaySample);
  store.workspace.recordUsageLedger({
    providerId: "claude-code",
    inputTokens: 9999,
    outputTokens: 999,
    estimatedCostUsd: 9.99,
    durationMs: 500,
  }, futureSample);

  // Subagent routing runs:
  // 1) Yesterday (should appear in rolling 7d, excluded from todayOnly)
  store.subagentRouting.recordRun({
    createdAt: yesterdayLate,
    finishedAt: yesterdayLate + 500,
    taskKind: "search_extract",
    tier: "light",
    readOnly: true,
    selectionMode: "default",
    providerId: "claude-code",
    armKey: "claude-code:haiku",
    status: "completed",
    durationMs: 500,
    stepCount: 2,
    inputTokens: 900,
    outputTokens: 200,
    outputChars: 400,
    reworkSignal: "clean_adoption",
    planStepId: "step_old",
    planSuggestedTier: "light",
    tierOverrideDirection: "none",
  });

  // 2) Today: plan-linked light run, clean adoption, tokens reported
  store.subagentRouting.recordRun({
    createdAt: todaySample,
    finishedAt: todaySample + 800,
    taskKind: "search_extract",
    tier: "light",
    readOnly: true,
    selectionMode: "bandit",
    providerId: "claude-code",
    armKey: "claude-code:haiku",
    status: "completed",
    durationMs: 800,
    stepCount: 3,
    inputTokens: 1500,
    outputTokens: 300,
    cacheReadTokens: 600,
    outputChars: 900,
    reworkSignal: "clean_adoption",
    planStepId: "step_1",
    planSuggestedTier: "light",
    tierOverrideDirection: "none",
  });

  // 3) Today: plan-linked heavy run with NULL tierOverrideDirection (must infer upgraded, NOT none)
  store.subagentRouting.recordRun({
    createdAt: todaySample + 1000,
    finishedAt: todaySample + 3200,
    taskKind: "code_review",
    tier: "heavy",
    readOnly: true,
    selectionMode: "explicit",
    providerId: "codex-cli",
    armKey: "codex-cli:gpt-5",
    status: "completed",
    durationMs: 2200,
    stepCount: 5,
    inputTokens: 4000,
    outputTokens: 1200,
    outputChars: 2400,
    reworkSignal: "rework_escalated",
    planStepId: "step_2",
    planSuggestedTier: "light",
  });

  // 4) Today: cache-only token run with downgraded tier + rework_retry + timed_out
  store.subagentRouting.recordRun({
    createdAt: todaySample + 2000,
    finishedAt: todaySample + 3000,
    taskKind: "general",
    tier: "light",
    readOnly: true,
    selectionMode: "default",
    providerId: "codex-cli",
    armKey: "codex-cli:mini",
    status: "timed_out",
    errorKind: "timeout",
    durationMs: 1000,
    stepCount: 1,
    cacheReadTokens: 50,
    outputChars: 0,
    reworkSignal: "rework_retry",
    planStepId: "step_3",
    planSuggestedTier: "balanced",
    tierOverrideDirection: "downgraded",
  });

  // 5) Today: ad-hoc balanced run (no plan step, unreported tokens, cancelled, degenerate_output)
  store.subagentRouting.recordRun({
    createdAt: todaySample + 3000,
    finishedAt: todaySample + 3500,
    taskKind: "general",
    tier: "balanced",
    readOnly: true,
    selectionMode: "default",
    providerId: "codex-cli",
    armKey: "codex-cli:mini",
    status: "cancelled",
    durationMs: 500,
    stepCount: 1,
    outputChars: 0,
    reworkSignal: "degenerate_output",
  });

  const todaySummary = await engine.handle("usage_analytics_summary", { todayOnly: true, now });
  assert.equal(todaySummary.rangeMode, "today");
  assert.equal(todaySummary.totals.runs, 1);
  assert.equal(todaySummary.totals.inputTokens, 2000);
  // todayOnly at 14:30 should only contain 15 hourly buckets (00:00..14:00), no yesterday buckets
  assert.equal(todaySummary.byHour.length, 15);
  assert.equal(todaySummary.byHour[0].label, "00:00");
  assert.equal(todaySummary.byHour[todaySummary.byHour.length - 1].label, "14:00");

  const sr = todaySummary.subagentRouting;
  assert.ok(sr);
  assert.equal(sr.retention.isPartial, false);
  assert.deepEqual(sr.retention.partialReasons, []);
  assert.equal(sr.totalRuns, 4);
  assert.equal(sr.statusCounts.completed, 2);
  assert.equal(sr.statusCounts.timedOut, 1);
  assert.equal(sr.statusCounts.cancelled, 1);
  assert.equal(sr.planLinkedRuns, 3);
  assert.equal(sr.planSuggestedRuns, 3);
  assert.equal(sr.planTierFollows, 1);
  assert.deepEqual(sr.tierOverrides, { none: 1, upgraded: 1, downgraded: 1 });
  assert.equal(sr.reworkCounts.cleanAdoption, 1);
  assert.equal(sr.reworkCounts.reworkEscalated, 1);
  assert.equal(sr.reworkCounts.reworkRetry, 1);
  assert.equal(sr.reworkCounts.degenerateOutput, 1);
  assert.equal(sr.reworkRuns, 3);
  // Cache-only run counts as reported
  assert.equal(sr.tokens.reportedRuns, 3);
  assert.equal(sr.tokens.unreportedRuns, 1);
  assert.equal(sr.tokens.inputTokens, 5500);
  assert.equal(sr.tokens.outputTokens, 1500);
  assert.equal(sr.tokens.cacheReadTokens, 650);
  assert.equal(sr.tokens.reworkInputTokens, 4000);
  assert.equal(sr.tokens.reworkOutputTokens, 1200);
  assert.equal(sr.tokens.reworkCacheReadTokens, 50);
  assert.deepEqual(sr.byTier.map((row) => row.tier), ["light", "balanced", "heavy"]);
  assert.equal(sr.byTier.reduce((sum, row) => sum + row.runs, 0), sr.totalRuns);

  const rolling7d = await engine.handle("usage_analytics_summary", { days: 7, now });
  assert.equal(rolling7d.rangeMode, "rolling");
  assert.equal(rolling7d.totals.runs, 2);
  assert.equal(rolling7d.subagentRouting.totalRuns, 5);
  assert.equal(rolling7d.subagentRouting.retention.isPartial, false);

  // Querying beyond 60-day retention marks isPartial with exceeds_retention_window
  const rolling90d = await engine.handle("usage_analytics_summary", { days: 90, now });
  assert.equal(rolling90d.subagentRouting.retention.isPartial, true);
  assert.deepEqual(rolling90d.subagentRouting.retention.partialReasons, ["exceeds_retention_window"]);

  const withoutSubagent = await engine.handle("usage_analytics_summary", {
    days: 7,
    includeSubagentRouting: false,
    now,
  });
  assert.equal(withoutSubagent.subagentRouting, undefined);
});

test("usage_analytics_summary MCP gateway tool validates arguments, works for owner, and rejects non-owner", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-usage-mcp-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  onCleanup(() => engine.close());

  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
    onUsageAnalyticsSummary: (args) => engine.handle("usage_analytics_summary", args),
  });
  onCleanup(() => bridge.close());

  const openSession = async (grant) => {
    const { url, token } = await bridge.issueToken(grant);
    const call = async (name, args) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const { result, error } = await response.json();
      if (error) throw new Error(error.message);
      const payload = JSON.parse(result.content[0].text);
      if (result.isError) throw new Error(payload.error);
      return payload;
    };
    return { call };
  };

  const ownerGrant = {
    runId: "run_owner",
    channelId: "channel:general",
    agentId: "agent_1",
    role: "worker",
    agent: {
      id: "agent_1",
      mcpPolicy: DEFAULT_MCP_POLICY,
      skillIds: [],
      executionSafetyMode: "readonly",
    },
    taskDir: dir,
    cwd: dir,
  };
  const owner = await openSession(ownerGrant);

  const helpRes = await owner.call("keyline_toolset_help", { toolset: "project_admin" });
  assert.equal(
    helpRes.tools.some((tool) => tool.name === "usage_analytics_summary" && tool.mode === "read"),
    true,
  );

  const readRes = await owner.call("keyline_toolset_read", {
    tool: "usage_analytics_summary",
    input: { todayOnly: true },
  });
  assert.equal(readRes.rangeMode, "today");
  assert.equal(readRes.totals.runs, 0);
  assert.equal(readRes.subagentRouting.totalRuns, 0);
  assert.equal(readRes.subagentRouting.planLinkedRate, 0);
  assert.deepEqual(readRes.subagentRouting.byTier.map((row) => row.tier), ["light", "balanced", "heavy"]);

  // Invalid argument types and out-of-range days must be explicitly rejected
  await assert.rejects(
    () => owner.call("keyline_toolset_read", { tool: "usage_analytics_summary", input: { todayOnly: "true" } }),
    /todayOnly/,
  );
  await assert.rejects(
    () => owner.call("keyline_toolset_read", { tool: "usage_analytics_summary", input: { includeSubagentRouting: "false" } }),
    /includeSubagentRouting/,
  );
  await assert.rejects(
    () => owner.call("keyline_toolset_read", { tool: "usage_analytics_summary", input: { days: 0 } }),
    /days/,
  );
  await assert.rejects(
    () => owner.call("keyline_toolset_read", { tool: "usage_analytics_summary", input: { days: 999 } }),
    /days/,
  );

  const colleague = await openSession({
    ...ownerGrant,
    runId: "run_colleague",
    externalTrustScope: "trusted_external",
  });

  await assert.rejects(
    () => colleague.call("keyline_toolset_read", {
      tool: "usage_analytics_summary",
      input: { todayOnly: true },
    }),
    /无权|不允许/,
  );
});
