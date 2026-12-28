import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { buildKeylineDeepLink } from "../../scripts/keyline-cli.mjs";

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
