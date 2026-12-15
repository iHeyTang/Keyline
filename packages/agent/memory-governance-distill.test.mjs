import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  auditMemoryHealth,
  buildMatterTraceForDistill,
  executeMemoryConsolidation,
  extractMatterWikiAdr,
} from "./memory-governance.ts";
import { analyzeAutomationOptimizationInsights } from "./automation-insights.ts";
import { readProjectWikiFile } from "./project-wiki.ts";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";

test("auditMemoryHealth detects cross-scope conflicts, duplicates, and stale/expired entries without ML", () => {
  const now = Date.now();
  const report = auditMemoryHealth(
    [
      { scope: "global", key: "reply_style", value: "先给结论再展开细节", source: "user", updatedAt: now - 1000 },
      { scope: "agent:coder", key: "reply-style", value: "先输出完整代码再解释", source: "agent:coder", updatedAt: now },
      { scope: "global", key: "deploy_branch", value: "发布分支统一使用 main 合并 dev 后打标签", source: "user", updatedAt: now },
      { scope: "global", key: "release_branch", value: "发布分支统一使用 main 合并 dev 后打标签发布", source: "user", updatedAt: now - 500 },
      { scope: "global", key: "temp_sprint", value: "本周临时冻结后端接口", kind: "situation", source: "user", updatedAt: now - 45 * 86_400_000 },
      { scope: "global", key: "expired_promo", value: "周末临时免审规则", source: "user", updatedAt: now - 10_000, validUntil: now - 1_000 },
    ],
    { now, staleDays: 30 },
  );

  assert.equal(report.conflicts.length, 1);
  assert.equal(report.conflicts[0].normalizedKey, "replystyle");
  assert.equal(report.duplicates.length, 1);
  assert.equal(report.staleEntries.length, 2);
  assert.ok(report.recommendations.length >= 3);
});

test("Agent-driven memory consolidation, Project Wiki ADR extraction, trace distillation, and automation insights work end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-memgov-test-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    // 1. Seed conflicting memories and consolidate via RPC
    store.memoryUpdate("global", "reply_style", "简短直接", "user");
    store.memoryUpdate("agent:agent:coder", "reply-style", "详细展开", "agent:coder");
    const audit = engine.handle("memory_audit_conflicts", { staleDays: 30 });
    assert.equal(audit.conflicts.length, 1);

    const merged = engine.handle("memory_consolidate", {
      action: "merge",
      targetScope: "global",
      targetKey: "reply_style",
      mergedValue: "结论先行，代码任务附带完整实现",
      removeEntries: [{ scope: "agent:agent:coder", key: "reply-style" }],
      reason: "合并冲突回复风格",
    });
    assert.equal(merged.ok, true);
    assert.equal(merged.removed, 1);

    const afterAudit = engine.handle("memory_audit_conflicts", {});
    assert.equal(afterAudit.conflicts.length, 0);

    // 2. Project Wiki ADR extraction from a Matter
    const org = store.workspace.upsertOrganization({ name: "Test Org" });
    const project = store.workspace.upsertProject({
      orgId: org.id,
      name: "Core Platform",
      description: "Main desktop workbench",
    });
    const matter = store.createBackgroundTask({
      requestId: "req-adr-1",
      projectId: project.id,
      title: "Migrate Sync Engine to BYO Storage",
      text: "将跨设备同步迁移至用户自有 iCloud / Private Git，检查 https://status.keyline.app/health 并落盘验证。",
      channelId: "channel:general",
      taskKind: "matter",
      bossSummary: "已完成 ZIP v2 备份与 BYO-Storage 同步落地，无中心云依赖。",
    });

    const adr = engine.handle("matter_extract_wiki_adr", {
      rootTaskId: matter.id,
      projectId: project.id,
      kind: "adr",
      writeToWiki: true,
    });
    assert.ok(adr.writtenPath);
    assert.match(adr.writtenPath, /^wiki\/adr\/ADR-/);
    const savedDoc = readProjectWikiFile(store.orgWorkspaceRoot(project.orgId), project, "wiki", adr.writtenPath);
    assert.match(savedDoc.content, /Migrate Sync Engine to BYO Storage/);
    assert.match(savedDoc.content, /BYO-Storage/);
    // Verify ADR is visible via project_wiki_read RPC and indexed in FTS search
    const viaRpc = engine.handle("project_wiki_read", {
      projectId: project.id,
      rootKey: "wiki",
      relativePath: adr.writtenPath,
    });
    assert.match(viaRpc.content, /BYO-Storage/);
    const ftsHits = store.workspaceFulltextSearch("BYO-Storage", org.id, 8);
    assert.ok(
      ftsHits.wiki.some((h) => h.projectId === project.id && h.relativePath === adr.writtenPath),
      "Expected ADR written by matter_extract_wiki_adr to be indexed in project Wiki FTS",
    );

    // 3. Trace-based distillation extracts detected URLs & pre-populated 0-Token script
    const trace = buildMatterTraceForDistill(store, matter.id);
    assert.deepEqual(trace.detectedUrls, ["https://status.keyline.app/health"]);
    assert.match(trace.suggestedMicroToolDraft.code, /status\.keyline\.app\/health/);
    assert.deepEqual(trace.suggestedMicroToolDraft.permissions, ["net:read"]);

    const rpcTrace = engine.handle("matter_get_trace_for_distill", { rootTaskId: matter.id });
    assert.equal(rpcTrace.rootTaskId, matter.id);

    // 4. Automation optimization insights detect high-frequency un-gated schedules
    store.createSchedule({
      requestId: "sch-insight-1",
      title: "每小时服务巡检",
      text: "检查服务状态并汇报",
      cadence: "hourly",
      startsAt: Date.now() + 60_000,
      timeZone: "Asia/Shanghai",
      enabled: true,
    });
    const insightsRes = engine.handle("automation_insights_get", {});
    assert.ok(insightsRes.insights.some((i) => i.kind === "add_zero_token_gate" && i.severity === "high"));

    const unitInsights = analyzeAutomationOptimizationInsights({
      schedules: [{
        id: "sch-1",
        title: "每日简报",
        prompt: "汇总",
        cadence: "daily",
        startsAt: Date.now(),
        enabled: true,
        toolId: "tool:check",
        toolGateMode: "always",
        notifyConnectorBindingId: "bind-1",
        onlyNotifyOnChange: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }],
    });
    assert.ok(unitInsights.some((i) => i.kind === "switch_on_change_gate"));
    assert.ok(unitInsights.some((i) => i.kind === "enable_change_only_notify"));
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
