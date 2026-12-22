import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

test("scheduleCloudWorkspaceProjectionSync honors maxWait under continuous bursts and includes liveState", async (t) => {
  const prevDisable = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
  const dir = mkdtempSync(join(tmpdir(), "keyline-proj-live-"));
  const store = new AgentStore(dir);
  let engine;
  try {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    engine = new AgentEngine(store, async () => null, () => {});
    const pushes = [];
    // Stub cloudService to simulate a signed-in workstation without network
    engine.cloudService.isSignedIn = () => true;
    engine.cloudService.projectionEnabled = () => true;
    engine.cloudService.pushWorkspaceProjection = async (payload) => {
      pushes.push({ at: Date.now(), payload });
      return {
        ok: true,
        entitiesUpserted: 0,
        messagesUpserted: 0,
        xraysUpserted: 0,
        pendingJobCount: 0,
      };
    };

    // The first four updates arrive at 0, 40, 80 and 120 ms. Check the exact
    // maxWait boundary without counting runner contention as debounce time.
    const startedAt = Date.now();
    for (let i = 0; i < 4; i += 1) {
      if (i) t.mock.timers.tick(40);
      engine.scheduleCloudWorkspaceProjectionSync(120, 150);
    }
    t.mock.timers.tick(29);
    assert.equal(pushes.length, 0);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].at - startedAt, 150);
    for (const interval of [10, 40]) {
      t.mock.timers.tick(interval);
      engine.scheduleCloudWorkspaceProjectionSync(120, 150);
    }
    assert.equal(pushes.length, 1);
    const liveState = pushes[0].payload.liveState;
    assert.ok(liveState && typeof liveState === "object", "projection push must include liveState");
    assert.deepEqual(liveState.activeRunCounts, { total: 0, byAgent: {} });
    assert.ok(Array.isArray(liveState.liveRuns));
    assert.ok(Array.isArray(liveState.activeAsyncCommands));
    assert.ok(Array.isArray(liveState.activeWakeupWatches));
  } finally {
    if (engine) await engine.close();
    t.mock.timers.reset();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    if (prevDisable !== undefined) process.env.KEYLINE_DISABLE_AUTO_SYNC = prevDisable;
  }
});

test("pushCloudWorkspaceProjectionNow never poisons hashes on failure, retries cleanly, and compacts oversized matter xrays", async () => {
  const prevDisable = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
  const dir = mkdtempSync(join(tmpdir(), "keyline-proj-retry-"));
  const store = new AgentStore(dir);
  let engine;
  try {
    engine = new AgentEngine(store, async () => null, () => {});
    engine.cloudService.isSignedIn = () => true;
    engine.cloudService.projectionEnabled = () => true;

    let attempts = 0;
    const succeededPayloads = [];
    engine.cloudService.pushWorkspaceProjection = async (payload) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("HTTP 413 simulated transient failure");
      }
      succeededPayloads.push(payload);
      return {
        ok: true,
        entitiesUpserted: Array.isArray(payload.entities) ? payload.entities.length : 0,
        messagesUpserted: 0,
        xraysUpserted: Array.isArray(payload.matterXrays) ? payload.matterXrays.length : 0,
        pendingJobCount: 0,
      };
    };

    // Attempt 1 fails -> hashes must NOT be committed
    await engine.pushCloudWorkspaceProjectionNow();
    assert.equal(attempts, 1);
    assert.equal(succeededPayloads.length, 0);

    // Clear auto-retry timer and invoke directly to verify attempt 2 still pushes all unsynced entities + liveState
    if (engine.cloudProjectionTimer) {
      clearTimeout(engine.cloudProjectionTimer);
      engine.cloudProjectionTimer = undefined;
    }
    await engine.pushCloudWorkspaceProjectionNow();
    assert.ok(attempts >= 2);
    assert.ok(succeededPayloads.length >= 1, "expected failed batch to be re-sent cleanly on retry");
    assert.ok(
      succeededPayloads.some((p) => Array.isArray(p.entities) && p.entities.length > 0),
      "expected unsynced entities to survive failed attempt without hash poisoning",
    );

    // Compact oversized xray (> 500KB) down to a projection-safe payload instead of dropping it
    const hugeBody = "x".repeat(30_000);
    const fakeHugeXray = {
      matter: { task: { id: "m_huge", title: "超长多仓库分析", status: "running" }, matterPhase: "running" },
      timeline: Array.from({ length: 30 }, (_, i) => ({
        id: `tl_${i}`,
        kind: "followup",
        at: 1000 + i,
        body: hugeBody,
      })),
      runsByTask: {
        m_huge: {
          runId: "r_huge",
          taskId: "m_huge",
          status: "running",
          tools: Array.from({ length: 10 }, (_, i) => ({
            id: `t_${i}`,
            name: "read_file",
            status: "completed",
            input: "i".repeat(20_000),
            output: "o".repeat(20_000),
          })),
          thinking: [{ label: "思考", detail: "d".repeat(10_000) }],
        },
      },
    };
    assert.ok(JSON.stringify(fakeHugeXray).length > 900_000);
    const compacted = engine.compactMatterXrayForProjection(fakeHugeXray);
    const compactedJson = JSON.stringify(compacted);
    assert.ok(
      compactedJson.length < 600_000,
      `expected compacted xray under 600KB, got ${compactedJson.length}`,
    );
    assert.equal(compacted.runsByTask.m_huge.status, "running");
  } finally {
    if (engine) await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    if (prevDisable !== undefined) process.env.KEYLINE_DISABLE_AUTO_SYNC = prevDisable;
  }
});

test("pushCloudWorkspaceProjectionNow skips unchanged dormant channels and inactive matter xrays on repeat syncs", async () => {
  const prevDisable = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
  const dir = mkdtempSync(join(tmpdir(), "keyline-proj-skip-"));
  const store = new AgentStore(dir);
  let engine;
  try {
    engine = new AgentEngine(store, async () => null, () => {});
    engine.cloudService.isSignedIn = () => true;
    engine.cloudService.projectionEnabled = () => true;
    engine.cloudService.pushWorkspaceProjection = async (payload) => ({
      ok: true,
      entitiesUpserted: Array.isArray(payload.entities) ? payload.entities.length : 0,
      messagesUpserted: Array.isArray(payload.messages) ? payload.messages.length : 0,
      xraysUpserted: Array.isArray(payload.matterXrays) ? payload.matterXrays.length : 0,
      pendingJobCount: 0,
    });

    const created = engine.handle("matter_create", {
      title: "历史已完成事项",
      text: "验证增量跳过",
    });
    const started = store.begin({
      requestId: "proj-skip-run-1",
      text: created.task.text,
      channelId: created.task.channelId,
      connection: { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
    }, created.task.text, created.task.id);
    store.saveAssistant(started.id, started.assistantId, "完成总结");
    store.finish(started.id, "completed");
    store.updateMatterMeta(created.task.id, { matterPhase: "completed", bossSummary: "已完成" });

    let xrayBuildCount = 0;
    const origGetXray = engine.getMatterXrayWithLiveState.bind(engine);
    engine.getMatterXrayWithLiveState = (id) => {
      xrayBuildCount += 1;
      return origGetXray(id);
    };

    let snapshotCount = 0;
    const origSnapshot = engine.snapshot.bind(engine);
    engine.snapshot = (beforeRunId, channelId) => {
      snapshotCount += 1;
      return origSnapshot(beforeRunId, channelId);
    };

    // First sync builds xray + snapshots and commits sigs after ACK
    await engine.pushCloudWorkspaceProjectionNow();
    assert.equal(xrayBuildCount, 1);
    assert.ok(snapshotCount >= 1);

    // Second sync with no changes must skip dormant channel snapshots AND unchanged inactive matter xray
    xrayBuildCount = 0;
    snapshotCount = 0;
    await engine.pushCloudWorkspaceProjectionNow();
    assert.equal(xrayBuildCount, 0, "expected unchanged inactive matter xray to be skipped");
    assert.equal(snapshotCount, 0, "expected dormant channels to skip full snapshot rebuild");

    // Mutating the matter invalidates its pre-signature and rebuilds xray cleanly
    store.updateMatterMeta(created.task.id, { bossSummary: "补充结论", touchUpdatedAt: true });
    await engine.pushCloudWorkspaceProjectionNow();
    assert.equal(xrayBuildCount, 1, "expected updated matter to rebuild xray");
  } finally {
    if (engine) await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    if (prevDisable !== undefined) process.env.KEYLINE_DISABLE_AUTO_SYNC = prevDisable;
  }
});
