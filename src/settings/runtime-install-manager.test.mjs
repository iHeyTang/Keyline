import assert from "node:assert/strict";
import test from "node:test";
import { RUNTIME_CATALOG_BY_PRESET } from "../../packages/agent/runtime-catalog.ts";
import {
  buildRuntimeInstallCompletionNotification,
  createRuntimeInstallManager,
  findFailedResultForPreset,
  isBackgroundBannerVisible,
  isPresetQueued,
  isPresetRunning,
  summarizeBatchResults,
} from "./runtime-install-manager.ts";

const codexEntry = RUNTIME_CATALOG_BY_PRESET.get("codex");
const claudeEntry = RUNTIME_CATALOG_BY_PRESET.get("claude");
const geminiEntry = RUNTIME_CATALOG_BY_PRESET.get("gemini");

assert.ok(codexEntry && claudeEntry && geminiEntry);

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("background minimize keeps polling, advances multi-item batch queue, and emits completion notification", async (t) => {
  let jobCounter = 0;
  const jobs = new Map();
  const notifications = [];
  const startedPresets = [];

  const mgr = createRuntimeInstallManager({
    pollIntervalMs: 15,
    notify: (payload) => {
      notifications.push(payload);
    },
    rpc: async (method, args = {}) => {
      if (method === "runtime_install_start") {
        const preset = String(args.preset);
        startedPresets.push(preset);
        const jobId = `job:${++jobCounter}:${preset}`;
        const job = {
          jobId,
          preset,
          providerId: `rt:${preset}`,
          name: preset === "codex" ? "Codex" : "Claude Code",
          action: "upgrade",
          manager: "npm",
          installScope: "managed",
          commandLine: `npm install ${preset}@latest`,
          status: "running",
          logs: [`$ npm install ${preset}@latest`],
          startedAt: 1000,
        };
        jobs.set(jobId, job);
        return { ...job, logs: [...job.logs] };
      }
      if (method === "runtime_install_status") {
        const job = jobs.get(String(args.jobId));
        return job ? { ...job, logs: [...job.logs] } : null;
      }
      return null;
    },
  });
  t.after(() => mgr.dispose());

  await mgr.startOrEnqueue([
    { entry: codexEntry, fromVersion: "0.175.0", targetVersion: "0.177.1", action: "upgrade" },
    { entry: claudeEntry, fromVersion: "2.1.40", targetVersion: "2.1.42", action: "upgrade" },
  ]);

  let snap = mgr.getSnapshot();
  assert.equal(snap.modalOpen, true);
  assert.equal(snap.backgrounded, false);
  assert.equal(snap.batchIndex, 1);
  assert.equal(snap.batchTotal, 2);
  assert.equal(isPresetRunning(snap, "codex"), true);
  assert.equal(isPresetQueued(snap, "claude"), true);
  assert.equal(isBackgroundBannerVisible(snap), false);

  // Send to background (equivalent to clicking "后台更新")
  mgr.minimizeToBackground();
  snap = mgr.getSnapshot();
  assert.equal(snap.modalOpen, false);
  assert.equal(snap.backgrounded, true);
  assert.equal(isBackgroundBannerVisible(snap), true);

  // Finish item 1/2 (Codex) while in background
  const codexJobId = snap.activeJob.jobId;
  jobs.set(codexJobId, {
    ...jobs.get(codexJobId),
    status: "succeeded",
    detectedVersion: "0.177.1",
    finishedAt: 2500,
  });

  for (let i = 0; i < 30 && mgr.getSnapshot().activeEntry?.preset === "codex"; i += 1) {
    await wait(15);
  }

  snap = mgr.getSnapshot();
  assert.equal(startedPresets.length, 2);
  assert.deepEqual(startedPresets, ["codex", "claude"]);
  assert.equal(snap.modalOpen, false);
  assert.equal(snap.backgrounded, true);
  assert.equal(snap.batchIndex, 2);
  assert.equal(snap.batchTotal, 2);
  assert.equal(isPresetRunning(snap, "claude"), true);
  assert.equal(snap.results.length, 1);
  assert.equal(snap.completionSeq, 1);
  assert.equal(notifications.length, 0);

  // Finish item 2/2 (Claude Code)
  const claudeJobId = snap.activeJob.jobId;
  jobs.set(claudeJobId, {
    ...jobs.get(claudeJobId),
    status: "succeeded",
    detectedVersion: "2.1.42",
    finishedAt: 4200,
  });

  for (let i = 0; i < 30 && mgr.getSnapshot().activeJob?.status === "running"; i += 1) {
    await wait(15);
  }

  snap = mgr.getSnapshot();
  assert.equal(snap.activeJob?.status, "succeeded");
  assert.equal(snap.results.length, 2);
  assert.equal(snap.completionSeq, 2);
  assert.equal(isBackgroundBannerVisible(snap), true);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, "已更新 2 款执行引擎");
  assert.equal(notifications[0].subtitle, "Codex、Claude Code");
  assert.deepEqual(notifications[0].target, {
    section: "settings",
    settingsPage: "runtimes",
    openRuntimeInstallModal: true,
  });

  // Dismissing summary clears banner cleanly
  mgr.dismissBackgroundSummary();
  assert.equal(isBackgroundBannerVisible(mgr.getSnapshot()), false);
});

test("enqueuing another engine while already updating in background appends to queue without popping modal", async (t) => {
  let jobCounter = 0;
  const jobs = new Map();

  const mgr = createRuntimeInstallManager({
    pollIntervalMs: 20,
    notify: () => {},
    rpc: async (method, args = {}) => {
      if (method === "runtime_install_start") {
        const preset = String(args.preset);
        const jobId = `job:${++jobCounter}:${preset}`;
        const job = {
          jobId,
          preset,
          providerId: `rt:${preset}`,
          name: preset,
          action: "upgrade",
          manager: "npm",
          commandLine: `npm install ${preset}@latest`,
          status: "running",
          logs: [],
          startedAt: 1000,
        };
        jobs.set(jobId, job);
        return job;
      }
      if (method === "runtime_install_status") {
        return jobs.get(String(args.jobId)) ?? null;
      }
      return null;
    },
  });
  t.after(() => mgr.dispose());

  await mgr.startOrEnqueue([{ entry: codexEntry, fromVersion: "0.175.0", targetVersion: "0.177.1" }]);
  mgr.minimizeToBackground();

  // Enqueue Gemini while Codex is running in background (plus duplicate Codex ignored)
  await mgr.startOrEnqueue([
    { entry: codexEntry },
    { entry: geminiEntry, action: "install" },
  ]);

  const snap = mgr.getSnapshot();
  assert.equal(snap.modalOpen, false);
  assert.equal(snap.backgrounded, true);
  assert.equal(snap.batchIndex, 1);
  assert.equal(snap.batchTotal, 2);
  assert.equal(isPresetRunning(snap, "codex"), true);
  assert.equal(isPresetQueued(snap, "gemini"), true);
});

test("batch partial failure preserves failed item for inspection and retryFailed re-runs only failed items", async (t) => {
  let attempts = 0;
  const jobs = new Map();
  const notifications = [];

  const mgr = createRuntimeInstallManager({
    pollIntervalMs: 15,
    notify: (payload) => notifications.push(payload),
    rpc: async (method, args = {}) => {
      if (method === "runtime_install_start") {
        const preset = String(args.preset);
        const attempt = ++attempts;
        const jobId = `job:${attempt}:${preset}`;
        const failFirstCodex = preset === "codex" && attempt === 1;
        const job = {
          jobId,
          preset,
          providerId: `rt:${preset}`,
          name: preset === "codex" ? "Codex" : "Claude Code",
          action: "upgrade",
          manager: "npm",
          commandLine: `npm install ${preset}@latest`,
          status: failFirstCodex ? "failed" : "succeeded",
          logs: failFirstCodex ? ["ERR! ETIMEDOUT"] : ["added 1 package"],
          startedAt: 1000,
          finishedAt: 1500,
          ...(failFirstCodex ? { error: "网络超时" } : { detectedVersion: "2.0.0" }),
        };
        jobs.set(jobId, job);
        return job;
      }
      return null;
    },
  });
  t.after(() => mgr.dispose());

  await mgr.startOrEnqueue(
    [
      { entry: codexEntry, fromVersion: "0.175.0", targetVersion: "0.177.1", action: "upgrade" },
      { entry: claudeEntry, fromVersion: "2.1.40", targetVersion: "2.1.42", action: "upgrade" },
    ],
    { openModal: false },
  );

  // Give microtasks a tick to finish both synchronous terminal jobs
  await wait(20);

  let snap = mgr.getSnapshot();
  const summary = summarizeBatchResults(snap);
  assert.equal(summary.total, 2);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 1);
  assert.ok(findFailedResultForPreset(snap, "codex"));
  assert.equal(findFailedResultForPreset(snap, "claude"), undefined);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, "引擎更新完成（1 项失败）");
  assert.equal(notifications[0].subtitle, "Codex");

  // Retry failed re-runs only Codex and opens modal
  await mgr.retryFailed();
  await wait(20);
  snap = mgr.getSnapshot();
  assert.equal(snap.modalOpen, true);
  assert.equal(snap.batchTotal, 1);
  assert.equal(snap.results.length, 1);
  assert.equal(snap.results[0].entry.preset, "codex");
  assert.equal(snap.results[0].job.status, "succeeded");
});

test("closeModal minimizes when running and clears state when finished; hydrateFromBackend re-attaches active sidecar job", async (t) => {
  const runningJob = {
    jobId: "rtjob:existing-1",
    preset: "codex",
    providerId: "rt:codex",
    name: "Codex",
    action: "upgrade",
    manager: "npm",
    commandLine: "npm install -g @openai/codex@latest",
    status: "running",
    logs: ["$ npm install -g @openai/codex@latest"],
    startedAt: 1000,
  };
  let cancelledId = null;

  const mgr = createRuntimeInstallManager({
    pollIntervalMs: 15,
    notify: () => {},
    rpc: async (method, args = {}) => {
      if (method === "runtime_install_list") return [runningJob];
      if (method === "runtime_install_status") return runningJob;
      if (method === "runtime_install_cancel") {
        cancelledId = String(args.jobId);
        return { ...runningJob, status: "cancelled", finishedAt: 2000 };
      }
      return null;
    },
  });
  t.after(() => mgr.dispose());

  await mgr.hydrateFromBackend();
  let snap = mgr.getSnapshot();
  assert.equal(snap.activeJob?.jobId, "rtjob:existing-1");
  assert.equal(snap.modalOpen, false);
  assert.equal(snap.backgrounded, true);
  assert.equal(isBackgroundBannerVisible(snap), true);

  // Open modal, then Escape/closeModal minimizes instead of cancelling
  mgr.openModal();
  assert.equal(mgr.getSnapshot().modalOpen, true);
  mgr.closeModal();
  assert.equal(mgr.getSnapshot().modalOpen, false);
  assert.equal(mgr.getSnapshot().activeJob?.status, "running");

  // Reopen modal and cancel
  mgr.openModal();
  await mgr.cancelCurrent();
  assert.equal(cancelledId, "rtjob:existing-1");
  assert.equal(mgr.getSnapshot().activeJob?.status, "cancelled");

  // Close modal after cancelled clears state
  mgr.closeModal();
  assert.equal(mgr.getSnapshot().activeJob, null);
});

test("buildRuntimeInstallCompletionNotification formats single upgrade version arrow cleanly", () => {
  const notif = buildRuntimeInstallCompletionNotification({
    activeJob: {
      jobId: "rtjob:1",
      preset: "codex",
      providerId: "rt:codex",
      name: "Codex",
      action: "upgrade",
      manager: "npm",
      commandLine: "npm install @openai/codex@latest",
      status: "succeeded",
      logs: [],
      startedAt: 1000,
      finishedAt: 5000,
      detectedVersion: "codex-cli 0.177.1",
    },
    activeEntry: codexEntry,
    activeFromVersion: "0.175.0",
    activeTargetVersion: "0.177.1",
    queue: [],
    results: [
      {
        entry: codexEntry,
        fromVersion: "0.175.0",
        targetVersion: "0.177.1",
        job: {
          jobId: "rtjob:1",
          preset: "codex",
          providerId: "rt:codex",
          name: "Codex",
          action: "upgrade",
          manager: "npm",
          commandLine: "npm install @openai/codex@latest",
          status: "succeeded",
          logs: [],
          startedAt: 1000,
          finishedAt: 5000,
          detectedVersion: "codex-cli 0.177.1",
        },
      },
    ],
    batchIndex: 1,
    batchTotal: 1,
    modalOpen: false,
    backgrounded: true,
    completionSeq: 1,
    lastCompletedJob: null,
  });

  assert.ok(notif);
  assert.equal(notif.title, "Codex 已更新");
  assert.equal(notif.subtitle, "v0.175.0 → v0.177.1");
});
