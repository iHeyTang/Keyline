import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

test("scheduleCloudWorkspaceProjectionSync honors maxWait under continuous bursts and includes liveState", async () => {
  const prevDisable = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
  const dir = mkdtempSync(join(tmpdir(), "keyline-proj-live-"));
  const store = new AgentStore(dir);
  let engine;
  try {
    engine = new AgentEngine(store, async () => null, () => {});
    const pushes = [];
    // Stub cloudService to simulate a signed-in workstation without network
    engine.cloudService.isSignedIn = () => true;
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

    // Simulate rapid streaming publish bursts every 40ms for 220ms with delay=120ms, maxWait=150ms.
    // Pure debounce would starve until 120ms AFTER the last burst (340ms+); maxWait must flush mid-burst!
    const startedAt = Date.now();
    for (let i = 0; i < 6; i += 1) {
      engine.scheduleCloudWorkspaceProjectionSync(120, 150);
      await new Promise((r) => setTimeout(r, 40));
    }

    assert.ok(pushes.length >= 1, `expected maxWait to flush during continuous bursts, got ${pushes.length} pushes`);
    assert.ok(
      pushes[0].at - startedAt < 320,
      `expected first flush well before burst end + delay, elapsed=${pushes[0].at - startedAt}ms`,
    );
    const liveState = pushes[0].payload.liveState;
    assert.ok(liveState && typeof liveState === "object", "projection push must include liveState");
    assert.deepEqual(liveState.activeRunCounts, { total: 0, byAgent: {} });
    assert.ok(Array.isArray(liveState.liveRuns));
    assert.ok(Array.isArray(liveState.activeAsyncCommands));
    assert.ok(Array.isArray(liveState.activeWakeupWatches));
  } finally {
    if (engine) await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    if (prevDisable !== undefined) process.env.KEYLINE_DISABLE_AUTO_SYNC = prevDisable;
  }
});
