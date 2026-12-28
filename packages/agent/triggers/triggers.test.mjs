import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SharedTriggerRuntime } from "./runtime.ts";
import { fetchAndExtractWebContent, normalizeMicroToolSignalBatch } from "./adapters.ts";

test("SharedTriggerRuntime deduplicates connector events, isolates listener errors, and pools fs.watch handles per directory", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-trigger-runtime-"));
  const runtime = new SharedTriggerRuntime({ maxConcurrentProbes: 2 });
  t.after(() => {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1. Connector event bus dedup + fanout + error isolation
  const receivedA = [];
  const receivedB = [];
  runtime.subscribeConnectorEvents("broken", () => {
    throw new Error("boom");
  });
  runtime.subscribeConnectorEvents("consumer-a", (obs) => {
    receivedA.push(obs.externalEventId);
  });
  runtime.subscribeConnectorEvents("consumer-b", async (obs) => {
    receivedB.push(obs.externalEventId);
  });

  const sampleObs = {
    externalEventId: "evt-100",
    platform: "feishu",
    endpointId: "ep-main",
    externalChatId: "oc_123",
    text: "hello",
    timestamp: Date.now(),
  };

  await runtime.publishConnectorEvent(sampleObs);
  await runtime.publishConnectorEvent(sampleObs); // duplicate should be dropped!
  assert.deepEqual(receivedA, ["evt-100"]);
  assert.deepEqual(receivedB, ["evt-100"]);

  // 2. Shared ref-counted fs.watch directory pool
  const fileA = join(dir, "a.flag");
  const fileB = join(dir, "b.flag");
  writeFileSync(fileA, "1", "utf8");
  writeFileSync(fileB, "1", "utf8");

  runtime.syncFileSubscriptions("wakeup", [
    { id: "trg-1", targetPath: fileA, onChange: () => {} },
    { id: "trg-2", targetPath: fileB, onChange: () => {} },
  ]);
  assert.equal(runtime.watchedDirectoryCount, 1, "two triggers in the same directory must share one OS watcher");

  runtime.unsubscribeFile("wakeup", "trg-1");
  assert.equal(runtime.watchedDirectoryCount, 1, "directory watcher stays open while another subscriber remains");

  runtime.unsubscribeFile("wakeup", "trg-2");
  assert.equal(runtime.watchedDirectoryCount, 0, "directory watcher closes when last subscriber leaves");

  // 3. Probe inflight dedup and concurrency cap
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const p1 = runtime.runProbe("probe-1", async () => {
    await gate;
    return "ok";
  });
  assert.equal(runtime.isProbeInflight("probe-1"), true);
  const dup = await runtime.runProbe("probe-1", async () => "dup");
  assert.equal(dup.started, false);
  assert.equal(runtime.canStartProbe("probe-2"), true);
  releaseFirst();
  const res1 = await p1;
  assert.equal(res1.started, true);
  assert.equal(res1.value, "ok");
  assert.equal(runtime.activeProbeCount, 0);
});

test("SharedTriggerRuntime supports per-subscriber error propagation and retryable delivery without re-firing deduplicated subscribers", async (t) => {
  const runtime = new SharedTriggerRuntime();
  t.after(() => runtime.stop());

  let wakeupCalls = 0;
  let signalFlowAttempts = 0;

  runtime.subscribeConnectorEvents("async-wakeup", () => {
    wakeupCalls += 1;
  }, { deduplicate: true, propagateErrors: false });

  runtime.subscribeConnectorEvents("signal-flows", async () => {
    signalFlowAttempts += 1;
    if (signalFlowAttempts === 1) {
      throw new Error("transient signal flow db lock");
    }
  }, { deduplicate: false, propagateErrors: true });

  const obs = {
    externalEventId: "evt-retry-1",
    platform: "feishu",
    endpointId: "ep-1",
    externalChatId: "oc_retry",
    text: "deploy done",
    timestamp: Date.now(),
  };

  // Attempt 1: SignalFlow throws and error propagates to upstream inbox retry queue
  await assert.rejects(() => runtime.publishConnectorEvent(obs), /transient signal flow db lock/);
  assert.equal(wakeupCalls, 1);
  assert.equal(signalFlowAttempts, 1);

  // Attempt 2 (retry with same externalEventId): SignalFlow succeeds while deduplicated wakeup is NOT re-fired
  await runtime.publishConnectorEvent(obs);
  assert.equal(wakeupCalls, 1, "deduplicated wakeup subscriber must not re-fire on inbox retry");
  assert.equal(signalFlowAttempts, 2, "non-deduplicated SignalFlow subscriber must receive retry");
});

test("SharedTriggerRuntime routes registered webhooks and shared adapters normalize web & micro-tool outputs", async (t) => {
  const runtime = new SharedTriggerRuntime();
  t.after(() => runtime.stop());

  const seen = [];
  const unsub = runtime.registerWebhookHandler("signal_flow", async (req) => {
    seen.push(req);
    return { ok: true, slug: req.slugOrToken };
  });

  const res = await runtime.dispatchWebhook("signal_flow", {
    slugOrToken: "ops-alerts",
    payload: { id: "a1" },
    secretToken: "sec-1",
    source: "http:POST /webhook/",
  });
  assert.deepEqual(res, { ok: true, slug: "ops-alerts" });
  assert.equal(seen.length, 1);
  unsub();
  assert.equal(await runtime.dispatchWebhook("signal_flow", { slugOrToken: "ops-alerts", payload: {} }), undefined);

  const web = await fetchAndExtractWebContent({
    url: "https://example.test/status",
    extractMode: "text",
    fetcher: async () => ({ ok: true, status: 200, statusText: "OK", text: "<html><body><h1>All Systems Go</h1></body></html>" }),
  });
  assert.equal(web.ok, true);
  assert.match(web.extracted, /All Systems Go/);
  assert.ok(web.hash.length > 0);

  assert.deepEqual(normalizeMicroToolSignalBatch({ skipped: true, cursor: "c1" }), {
    items: [],
    nextCursor: "c1",
    skipped: true,
  });
  assert.deepEqual(normalizeMicroToolSignalBatch({ items: [{ id: 1 }], cursor: "c2" }), {
    items: [{ id: 1 }],
    nextCursor: "c2",
    skipped: false,
  });
});
