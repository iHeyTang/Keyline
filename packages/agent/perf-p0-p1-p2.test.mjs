import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { CapabilityHost } from "./plugins/capability-host.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { RuntimeBrokerClient } from "./runtime-broker-client.ts";
import { RuntimeBrokerServer } from "./runtime-broker-server.ts";
import { RuntimeQuotaService } from "./runtime-quota.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("P0-1: store.snapshot uses CROSS JOIN plan for conversation_restarts and preserves restartAfter", () => {
  const dir = makeTempDir("kl-perf-snap-");
  const store = new AgentStore(dir);
  try {
    seedTestTeam(store.workspace);
    const chId = DEFAULT_CHANNEL_ID;

    const r1 = store.begin({ requestId: "m1", text: "first", channelId: chId, agentId: "agent:coder" }, "first");
    store.finish(r1.id, "completed");
    for (let i = 0; i < 20; i += 1) {
      const t = store.createBackgroundTask({
        requestId: `bg-task-${i}`, title: `bg ${i}`, text: `bg ${i}`,
        channelId: chId, assigneeAgentId: "agent:coder",
      });
      const bg = store.begin({ requestId: `bg-${i}`, text: `bg ${i}`, channelId: chId, agentId: "agent:coder" }, `bg ${i}`, t.id);
      store.finish(bg.id, "completed");
    }
    store.restart(chId);
    const r2 = store.begin({ requestId: "m2", text: "second", channelId: chId, agentId: "agent:coder" }, "second");
    store.finish(r2.id, "completed");

    // Verify query plan drives restartAfter subquery from conversation_restarts
    const eqp = store.db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT r.id, (
        SELECT MAX(marker.created_at) FROM conversation_restarts marker CROSS JOIN runs after ON after.id = marker.after_run_id
        WHERE after.channel_id = r.channel_id AND after.rowid >= r.rowid AND after.rowid < COALESCE((
          SELECT next.rowid FROM runs next WHERE next.channel_id = r.channel_id AND next.rowid > r.rowid AND next.background_only = 0 AND next.topic_id IS NULL AND next.rewound_at IS NULL
          ORDER BY next.rowid LIMIT 1
        ), 9223372036854775807)
      ) AS restartAfter FROM runs r
      WHERE r.background_only = 0 AND r.topic_id IS NULL AND r.rewound_at IS NULL AND r.channel_id = ?
      ORDER BY r.rowid DESC LIMIT 51
    `).all(chId);
    const details = eqp.map((row) => String(row.detail));
    const markerIdx = details.findIndex((d) => d.includes("marker"));
    const afterIdx = details.findIndex((d) => d.includes("SEARCH after"));
    assert.ok(markerIdx >= 0 && afterIdx > markerIdx, `expected marker before runs after, got: ${details.join(" | ")}`);
    assert.ok(details.some((d) => d.includes("runs_channel_main_idx")), `expected runs_channel_main_idx in plan, got: ${details.join(" | ")}`);

    // Verify restartAfter projection is still accurate
    const snap = store.snapshot(undefined, chId);
    const run1 = snap.runs.find((r) => r.id === r1.id);
    const run2 = snap.runs.find((r) => r.id === r2.id);
    assert.ok(typeof run1?.restartAfter === "number" && run1.restartAfter > 0);
    assert.equal(run2?.restartAfter, undefined);

    // P1-1: conversationPage snapshot hits completedRunCache on repeated reads
    const page1 = store.snapshot(undefined, chId, true);
    const page2 = store.snapshot(undefined, chId, true);
    assert.equal(page1.runs.length, 2);
    assert.equal(page2.runs.length, 2);
    assert.equal(page2.runs[0].id, page1.runs[0].id);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-2: channel_workspace_bundle hud mode returns lightweight payload without snapshot/documents/tools", async () => {
  const dir = makeTempDir("kl-perf-hud-");
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    seedTestTeam(store.workspace);
    const orgId = store.workspace.getActiveOrganizationId();
    store.workspace.upsertDocument({ orgId: orgId ?? undefined, channelId: DEFAULT_CHANNEL_ID, docKey: "big", title: "Big", content: "x".repeat(4000) });

    const hud = await engine.handle("channel_workspace_bundle", { channelId: DEFAULT_CHANNEL_ID, hud: true });
    assert.ok(Array.isArray(hud.matters));
    assert.ok(Array.isArray(hud.inbox));
    assert.ok(Array.isArray(hud.agents));
    assert.ok(Array.isArray(hud.approvals));
    assert.equal(hud.snapshot, undefined);
    assert.equal(hud.documents, undefined);
    assert.equal(hud.tools, undefined);
    assert.equal(hud.allTasks, undefined);

    const hudWithTasks = await engine.handle("channel_workspace_bundle", {
      channelId: DEFAULT_CHANNEL_ID, hud: true, includeAllTasks: true,
    });
    assert.ok(Array.isArray(hudWithTasks.allTasks));
    assert.equal(hudWithTasks.snapshot, undefined);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-3a: CapabilityHost coalesces concurrent rescans and RemoteTools backs off failed discovery", async () => {
  const dir = makeTempDir("kl-perf-cap-");
  let statusCalls = 0;
  let discoverCalls = 0;
  let shouldFailDiscover = true;
  const manifest = {
    slug: "test-mcp-cap",
    name: "Test MCP",
    version: "1.0.0",
    contributes: {
      accounts: [{ id: "acct", title: "Acct", mcpUrl: "https://example.com/mcp", mcpDiscovery: true }],
      actions: [],
      resources: [],
      eventSources: [],
    },
  };
  const mcp = {
    status: async () => {
      statusCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { connected: true, pending: false, identity: "u-1", source: "keyline", accountLabel: "User" };
    },
    discover: async () => {
      discoverCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      if (shouldFailDiscover) throw new Error("mcp offline");
      return {
        tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }],
      };
    },
    suspend() {},
    close() {},
  };
  const host = new CapabilityHost({
    registry: { capabilityManifests: () => [{ manifest, generation: 1, platforms: new Map() }] },
    connectors: { store: { listEndpoints: () => [], listChannelLinksByChannelIds: () => [] } },
    store: { dataDir: dir, workspace: { getAgent: () => ({ id: "a1" }) } },
    mcp,
    browser: { getStatus: () => ({ tabs: [] }) },
  });
  try {
    // 1. Concurrent plugin_capability_list calls share a single in-flight rescan
    const [a, b, c] = await Promise.all([
      host.handle("plugin_capability_list", {}),
      host.handle("plugin_capability_list", {}),
      host.handle("plugin_capability_list", {}),
    ]);
    assert.equal(statusCalls, 1, "concurrent rescans should be single-flighted");
    assert.equal(discoverCalls, 1, "initial failed discovery should only run once across concurrent lists");
    assert.ok(a.plugins[0].identities[0].error);
    assert.equal(b.plugins[0].identities[0].endpointId, c.plugins[0].identities[0].endpointId);

    // 2. Subsequent list hits failure backoff instead of re-probing a broken MCP server
    const t0 = Date.now();
    await host.handle("plugin_capability_list", {});
    assert.equal(discoverCalls, 1, "failed catalog discovery should be backed off during cooldown");
    assert.ok(Date.now() - t0 < 200);

    // 3. Explicit refresh bypasses backoff and discovers tools once recovered
    shouldFailDiscover = false;
    const refreshed = await host.handle("plugin_capability_list", { refresh: true });
    assert.equal(discoverCalls, 2);
    assert.equal(refreshed.plugins[0].actions.length, 1);
    assert.equal(refreshed.plugins[0].identities[0].error, undefined);
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-3b: RuntimeQuotaService uses stale-while-revalidate for non-forced calls after TTL", async () => {
  let now = Date.parse("2026-12-24T10:00:00Z");
  let probeCalls = 0;
  let remaining = 0.8;
  const agy = {
    id: "rt:agy", name: "Antigravity", kind: "cli_process", preset: "agy",
    available: true, config: {}, createdAt: now, updatedAt: now,
  };
  const service = new RuntimeQuotaService({
    getLocalUsageByProvider: () => ({}),
    agyProbeOverride: async () => {
      probeCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [{
                name: "Gemini Models",
                buckets: [{
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: remaining,
                  reset_time: "2026-12-24T15:00:00Z",
                }],
              }],
            },
          },
        }),
      };
    },
    nowFn: () => now,
  });

  const first = await service.getQuotaStatus(agy);
  assert.equal(probeCalls, 1);
  assert.equal(first.windows[0]?.remainingPercent, 80);

  // Advance past 60s TTL (before reset_time): non-forced call returns cached immediately and refreshes in background
  now += 120_000;
  remaining = 0.5;
  const t0 = Date.now();
  const stale = await service.getQuotaStatus(agy);
  assert.ok(Date.now() - t0 < 30, "SWR should return immediately without waiting for slow CLI probe");
  assert.equal(stale.windows[0]?.remainingPercent, 80);

  // After background probe settles, cache holds fresh value
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(probeCalls, 2);
  const fresh = await service.getQuotaStatus(agy);
  assert.equal(fresh.windows[0]?.remainingPercent, 50);
});

test("P1-1 & P1-2: batch listMatters, paged getMatterXray cache, and cached batch getMatterUsage", () => {
  const dir = makeTempDir("kl-perf-p1-");
  const store = new AgentStore(dir);
  try {
    seedTestTeam(store.workspace);
    const orgId = store.workspace.getActiveOrganizationId();

    const m1 = store.createBackgroundTask({
      requestId: "matter:1", title: "Matter 1", text: "Do A",
      orgId: orgId ?? undefined, channelId: DEFAULT_CHANNEL_ID, taskKind: "matter",
      ownerAgentId: "agent:coder", assigneeAgentId: "agent:coder",
    });
    const m2 = store.createBackgroundTask({
      requestId: "matter:2", title: "Matter 2", text: "Do B",
      orgId: orgId ?? undefined, channelId: DEFAULT_CHANNEL_ID, taskKind: "matter",
      ownerAgentId: "agent:coder", assigneeAgentId: "agent:coder",
    });
    const sub = store.createBackgroundTask({
      requestId: "sub:1", title: "Sub 1", text: "Step",
      orgId: orgId ?? undefined, channelId: DEFAULT_CHANNEL_ID, taskKind: "subtask",
      rootTaskId: m1.id, parentTaskId: m1.id, assigneeAgentId: "agent:reviewer",
    });
    const run = store.begin({
      requestId: "run:sub1", text: "Step", channelId: DEFAULT_CHANNEL_ID, agentId: "agent:reviewer",
    }, "Step", sub.id);
    store.toolStart(run.id, "t1", "read_file", "Read", "{}");
    store.toolEnd(run.id, "t1", "read_file", undefined, "ok");
    store.event(run.id, "run_usage", { inputTokens: 120, outputTokens: 80 });
    store.finish(run.id, "completed");

    store.workspace.createApproval({
      orgId: orgId ?? undefined, channelId: DEFAULT_CHANNEL_ID, taskId: m1.id, rootTaskId: m1.id,
      agentId: "agent:coder", actionKind: "plan_approval", title: "Confirm",
    });

    const listed = store.listMatters({ orgId: orgId ?? undefined });
    assert.equal(listed.length, 2);
    const sum1 = listed.find((m) => m.task.id === m1.id);
    const sum2 = listed.find((m) => m.task.id === m2.id);
    assert.equal(sum1?.pendingDecisionCount, 1);
    assert.equal(sum1?.subtaskCount, 1);
    assert.ok(sum1?.collaboratorIds.includes("agent:reviewer"));
    assert.equal(sum2?.pendingDecisionCount, 0);

    // Paged matter_xray caches completed runs and preserves traceCount
    const xray1 = store.getMatterXray(m1.id, {});
    const xray2 = store.getMatterXray(m1.id, {});
    assert.equal(xray1.runsByTask[sub.id]?.traceCount, 1);
    assert.equal(xray2.runsByTask[sub.id]?.traceCount, 1);
    assert.equal(xray2.runsByTask[sub.id]?.usage?.inputTokens, 120);

    // getMatterUsage returns accurate totals and invalidates on new usage event
    const u1 = store.getMatterUsage(m1.id);
    assert.equal(u1.totalTokens, 200);
    const u2 = store.getMatterUsage(m1.id);
    assert.equal(u2.totalTokens, 200);

    const run2 = store.begin({
      requestId: "run:m1", text: "Do A", channelId: DEFAULT_CHANNEL_ID, agentId: "agent:coder",
    }, "Do A", m1.id);
    store.event(run2.id, "run_usage", { inputTokens: 50, outputTokens: 50 });
    store.finish(run2.id, "completed");
    const u3 = store.getMatterUsage(m1.id);
    assert.equal(u3.totalTokens, 300);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-3: pruneHistoricalTraces removes old cli_log and trims old tool outputs while protecting running & recent runs", () => {
  const dir = makeTempDir("kl-perf-prune-");
  const store = new AgentStore(dir);
  try {
    seedTestTeam(store.workspace);

    const now = Date.now();
    const oldAt = now - 20 * 86_400_000;

    // 1. Old completed run -> cli_log deleted, huge tool output trimmed, run_usage kept
    const oldRun = store.begin({ requestId: "old", text: "old", channelId: DEFAULT_CHANNEL_ID, agentId: "agent:coder" }, "old");
    store.event(oldRun.id, "cli_log", { stream: "stdout", line: "log 1" });
    store.event(oldRun.id, "cli_log", { stream: "stdout", line: "log 2" });
    store.event(oldRun.id, "run_usage", { inputTokens: 10, outputTokens: 5 });
    store.toolStart(oldRun.id, "tool-old", "command_execution", "cmd", "x".repeat(6000));
    store.toolEnd(oldRun.id, "tool-old", "command_execution", undefined, "y".repeat(8000));
    store.finish(oldRun.id, "completed");
    store.db.prepare("UPDATE runs SET created_at = ?, updated_at = ? WHERE id = ?").run(oldAt, oldAt, oldRun.id);

    // 2. Old RUNNING run -> MUST NOT be touched
    const liveRun = store.begin({ requestId: "live", text: "live", channelId: DEFAULT_CHANNEL_ID, agentId: "agent:coder" }, "live");
    store.event(liveRun.id, "cli_log", { stream: "stdout", line: "still running" });
    store.db.prepare("UPDATE runs SET created_at = ?, updated_at = ? WHERE id = ?").run(oldAt, oldAt, liveRun.id);

    // 3. Recent completed run with excessive cli_log -> capped to maxCliLogsPerCompletedRun
    const noisyRun = store.begin({ requestId: "noisy", text: "noisy", channelId: DEFAULT_CHANNEL_ID, agentId: "agent:coder" }, "noisy");
    for (let i = 0; i < 80; i += 1) {
      store.event(noisyRun.id, "cli_log", { stream: "stdout", line: `line-${i}` });
    }
    store.finish(noisyRun.id, "completed");

    const res = store.pruneHistoricalTraces({
      now,
      cliLogRetentionDays: 7,
      keepRecentCliLogRuns: 1,
      maxCliLogsPerCompletedRun: 50,
      toolOutputRetentionDays: 14,
      keepRecentToolOutputRuns: 1,
      maxTrimmedToolChars: 1024,
    });
    assert.ok(res.prunedCliLogEvents >= 32, `expected >= 32 pruned cli_log events, got ${res.prunedCliLogEvents}`);
    assert.equal(res.trimmedToolExecutions, 1);

    // Old run: cli_log gone, run_usage intact, tool output trimmed
    const oldCli = store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND kind = 'cli_log'").get(oldRun.id).n;
    const oldUsage = store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND kind = 'run_usage'").get(oldRun.id).n;
    const oldTool = store.db.prepare("SELECT output FROM tool_executions WHERE run_id = ? AND id = 'tool-old'").get(oldRun.id).output;
    assert.equal(oldCli, 0);
    assert.equal(oldUsage, 1);
    assert.ok(oldTool.length < 1100 && oldTool.includes("历史工具输出已自动精简"));

    // Live running run untouched
    const liveCli = store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND kind = 'cli_log'").get(liveRun.id).n;
    assert.equal(liveCli, 1);

    // Noisy recent run capped to 50 newest cli_log rows
    const noisyCli = store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND kind = 'cli_log'").get(noisyRun.id).n;
    assert.equal(noisyCli, 50);

    // Compaction skips while a run is still running
    const skipped = store.compactDatabaseIfNeeded({ minReclaimBytes: 0, minFreelistRatio: 0 });
    assert.equal(skipped.compacted, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P2-1: RuntimeBrokerServer automatically reaps unattached live child processes after grace timeout", {
  skip: process.platform === "win32",
}, async () => {
  const dir = makeTempDir("kl-perf-broker-");
  const server = new RuntimeBrokerServer({
    dataDir: dir,
    idleOrphanExitMs: 30_000,
    unattachedProcReapMs: 1_000,
  });
  await server.start();
  const client = new RuntimeBrokerClient({ dataDir: dir });
  try {
    const connected = await client.connectExistingOnly();
    assert.equal(connected, true);

    const handle = await client.spawnProcess({
      executable: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: dir,
      env: process.env,
      runId: "orphan-run",
    });
    const procId = handle.procId;
    const before = await client.inspectProcess(procId);
    assert.equal(before?.alive, true);

    // Detach client without reattaching -> broker should reap the orphaned child process
    await client.call("proc.detach", { procId });
    const deadline = Date.now() + 4_500;
    let alive = true;
    while (Date.now() < deadline) {
      const info = await client.inspectProcess(procId);
      if (!info || !info.alive) {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.equal(alive, false, "expected broker to reap unattached live process after unattachedProcReapMs");
  } finally {
    client.disconnectForRestart();
    await server.shutdown({ killProcesses: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
