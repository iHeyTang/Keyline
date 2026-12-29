import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

test("SharedTriggerRuntime runs unified periodic jobs without re-entry and supervises external runtimes", async (t) => {
  const runtime = new SharedTriggerRuntime();
  t.after(() => runtime.stop());

  // 1. Unified periodic scheduler: fires, isolates errors, avoids overlap, unregisters cleanly
  let ticksA = 0;
  let ticksB = 0;
  let releaseSlow;
  const slowGate = new Promise((r) => { releaseSlow = r; });

  const unsubBroken = runtime.registerPeriodicJob({
    id: "broken_job",
    intervalMs: 60_000,
    onTick: () => { throw new Error("boom"); },
  });
  const unsubSlow = runtime.registerPeriodicJob({
    id: "slow_job",
    intervalMs: 60_000,
    onTick: async () => {
      ticksA += 1;
      await slowGate;
    },
  });
  const unsubFast = runtime.registerPeriodicJob({
    id: "fast_job",
    intervalMs: 60,
    initialDelayMs: 20,
    onTick: () => { ticksB += 1; },
  });

  assert.equal(runtime.periodicJobCount, 3);
  await runtime.tickPeriodicJobNow("broken_job"); // must not throw

  const inflightTick = runtime.tickPeriodicJobNow("slow_job");
  const overlapped = await runtime.tickPeriodicJobNow("slow_job");
  assert.equal(overlapped, false, "in-flight periodic job must not overlap");
  releaseSlow();
  await inflightTick;
  assert.equal(ticksA, 1);

  await new Promise((r) => setTimeout(r, 90));
  assert.ok(ticksB >= 1, "adaptive master timer should fire periodic job");

  unsubBroken();
  unsubSlow();
  unsubFast();
  assert.equal(runtime.periodicJobCount, 0);

  // 2. External plugin runtime supervision (acquire -> start -> sync -> stop/release)
  const calls = [];
  let running = false;
  const hooks = {
    acquire: () => {
      calls.push("acquire");
      return () => calls.push("release");
    },
    start: () => {
      running = true;
      calls.push("start");
    },
    sync: () => {
      calls.push("sync");
    },
    stop: () => {
      running = false;
      calls.push("stop");
    },
    isRunning: () => running,
  };

  runtime.syncExternalRuntimes([{ id: "plugin_bg:keyline-github", active: true, hooks }], "start");
  assert.deepEqual(calls, ["acquire", "start"]);
  assert.equal(runtime.activeExternalRuntimeCount, 1);

  runtime.syncExternalRuntimes([{ id: "plugin_bg:keyline-github", active: true, hooks }], "sync");
  assert.deepEqual(calls, ["acquire", "start", "sync"]);

  // Deactivating while running calls stop + release
  runtime.syncExternalRuntimes([{ id: "plugin_bg:keyline-github", active: false, hooks }], "sync");
  assert.deepEqual(calls, ["acquire", "start", "sync", "stop", "release"]);
  assert.equal(runtime.activeExternalRuntimeCount, 0);

  // Re-activating and calling runtime.stop() releases lease WITHOUT forcing runtime.stop (planned restart safe)
  runtime.syncExternalRuntimes([{ id: "plugin_bg:keyline-github", active: true, hooks }], "start");
  runtime.stop();
  assert.deepEqual(calls, ["acquire", "start", "sync", "stop", "release", "acquire", "start", "release"]);
});

test("SharedTriggerRuntime validates periodic intervals, re-acquires/starts on hot-upgraded external host, and evicts deleted shared dirs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-trigger-p1-"));
  const subDir = join(dir, "watched");
  mkdirSync(subDir);
  const runtime = new SharedTriggerRuntime();
  t.after(() => {
    runtime.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1. P2-2: Non-finite / non-positive periodic interval is rejected
  assert.throws(
    () => runtime.registerPeriodicJob({ id: "bad", intervalMs: Number.NaN, onTick: () => {} }),
    /positive finite/,
  );
  assert.throws(
    () => runtime.registerPeriodicJob({ id: "zero", intervalMs: 0, onTick: () => {} }),
    /positive finite/,
  );

  // 2. P1-2: In-place plugin host hot-upgrade (instance changes under same id) releases old host, acquires new host, and calls start()
  const events = [];
  const makeHost = (tag) => {
    let running = false;
    const obj = { tag };
    return {
      instance: obj,
      setRunning: (val) => { running = val; },
      hooks: {
        acquire: () => {
          events.push(`${tag}:acquire`);
          return () => events.push(`${tag}:release`);
        },
        start: () => {
          running = true;
          events.push(`${tag}:start`);
        },
        sync: () => { events.push(`${tag}:sync`); },
        stop: () => {
          running = false;
          events.push(`${tag}:stop`);
        },
        isRunning: () => running,
      },
    };
  };

  const h1 = makeHost("h1");
  const h2 = makeHost("h2");
  runtime.syncExternalRuntimes([{ id: "plugin_bg:gh", active: true, instance: h1.instance, hooks: h1.hooks }], "start");
  // Within 15s cold-boot grace, temporarily not-running same instance still calls sync (no boot storm)
  h1.setRunning(false);
  runtime.syncExternalRuntimes([{ id: "plugin_bg:gh", active: true, instance: h1.instance, hooks: h1.hooks }], "sync");
  // Hot upgrade swaps host instance -> MUST release h1, acquire h2, and call h2:start even within 15s!
  runtime.syncExternalRuntimes([{ id: "plugin_bg:gh", active: true, instance: h2.instance, hooks: h2.hooks }], "sync");
  assert.deepEqual(events, ["h1:acquire", "h1:start", "h1:sync", "h1:release", "h2:acquire", "h2:start"]);

  // 3. P1-1 & recursive pool keying: recursive vs non-recursive pool separation + inode swap & eviction on directory removal
  let errorsA = 0;
  let errorsB = 0;
  let errorsSharedPeer = 0;
  assert.equal(runtime.subscribeFile("fw", { id: "a", targetPath: subDir, recursive: false, onError: () => { errorsA += 1; } }), true);
  assert.equal(runtime.subscribeFile("sf", { id: "peer", targetPath: subDir, recursive: false, onError: () => { errorsSharedPeer += 1; } }), true);
  assert.equal(runtime.subscribeFile("sf", { id: "b", targetPath: subDir, recursive: true, onError: () => { errorsB += 1; } }), true);
  // On platforms supporting recursive fs.watch (macOS/Win), 2 distinct pool keys; fallback platforms share 1.
  assert.ok(runtime.watchedDirectoryCount >= 1 && runtime.watchedDirectoryCount <= 2);

  // Replace directory at the same path (new inode) -> refreshDirWatcherIfReplaced reopens cleanly keeping both shared peers
  const archivedDir = join(dir, "watched-old");
  renameSync(subDir, archivedDir);
  mkdirSync(subDir);
  assert.equal(runtime.subscribeFile("fw", { id: "a", targetPath: subDir, recursive: false, onError: () => { errorsA += 1; } }), true);
  assert.equal(errorsSharedPeer, 0, "successful inode refresh must preserve peers without firing onError");

  // Removing a parent directory whose child file path is watched returns false cleanly
  const nestedTarget = join(subDir, "nested", "signal.txt");
  mkdirSync(join(subDir, "nested"));
  assert.equal(runtime.subscribeFile("wk", { id: "nested", targetPath: nestedTarget, recursive: false }), true);
  rmSync(join(subDir, "nested"), { recursive: true, force: true });
  assert.equal(runtime.subscribeFile("wk", { id: "nested", targetPath: nestedTarget, recursive: false }), false);

  // Recreate nested dir -> fresh subscribe succeeds cleanly on new inode
  mkdirSync(join(subDir, "nested"));
  assert.equal(runtime.subscribeFile("wk", { id: "nested", targetPath: nestedTarget, recursive: false }), true);
  assert.ok(runtime.watchedDirectoryCount >= 2);
  assert.equal(errorsA, 0);
  assert.equal(errorsB, 0);
});
