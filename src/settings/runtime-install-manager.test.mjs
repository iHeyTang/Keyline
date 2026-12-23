import assert from "node:assert/strict";
import test from "node:test";
import { RUNTIME_CATALOG_BY_PRESET } from "../../packages/agent/runtime-catalog.ts";
import {
  buildRuntimeInstallCompletionNotification,
  createRuntimeInstallManager,
  findFailedResultForPreset,
  findSidecarJob,
  isBackgroundBannerVisible,
  isPresetQueued,
  isPresetRunning,
  isSidecarRunning,
  summarizeBatchResults,
} from "./runtime-install-manager.ts";

const codexEntry = RUNTIME_CATALOG_BY_PRESET.get("codex");
const claudeEntry = RUNTIME_CATALOG_BY_PRESET.get("claude");
const grokEntry = RUNTIME_CATALOG_BY_PRESET.get("grok");

assert.ok(codexEntry && claudeEntry && grokEntry);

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
    { entry: grokEntry, action: "install" },
  ]);

  const snap = mgr.getSnapshot();
  assert.equal(snap.modalOpen, false);
  assert.equal(snap.backgrounded, true);
  assert.equal(snap.batchIndex, 1);
  assert.equal(snap.batchTotal, 2);
  assert.equal(isPresetRunning(snap, "codex"), true);
  assert.equal(isPresetQueued(snap, "grok"), true);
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

test("mirror retry keeps other batch results and passes only the selected failed runtime or sidecar receipt", async (t) => {
  const starts = [];
  const sidecar = { slug: "example", name: "Example", shortName: "Example", command: "example", manager: "npm", packageName: "example" };
  const network = { kind: "network", mirrorRetry: true };
  const job = { manager: "npm", installScope: "managed", commandLine: "npm install", logs: [], startedAt: 1000 };
  const mgr = createRuntimeInstallManager({
    notify: () => {},
    rpc: async (method, args) => {
      if (method === "runtime_install_start") {
        starts.push({ method, args });
        const { preset, retryWithMirrorFromJobId } = args;
        const runtime = { ...job, preset, providerId: `rt:${preset}`, name: preset, action: "install" };
        return retryWithMirrorFromJobId
          ? { ...runtime, jobId: "mirror-runtime", status: "succeeded" }
          : { ...runtime, jobId: preset, status: "failed", npmFailure: preset === "codex" ? network : undefined };
      }
      if (method === "plugin_sidecar_install") {
        starts.push({ method, args });
        return {
          ...job, ...sidecar,
          ...(args.retryWithMirrorFromJobId
            ? { jobId: "mirror-sidecar", status: "running" }
            : { jobId: "failed-sidecar", status: "failed", npmFailure: network }),
        };
      }
      if (method === "plugin_sidecar_install_cancel") {
        return { ...job, ...sidecar, jobId: "mirror-sidecar", status: "cancelled" };
      }
      return null;
    },
  });
  t.after(() => mgr.dispose());

  await mgr.startOrEnqueue([{ entry: codexEntry }, { entry: claudeEntry }, { sidecar }]);
  await wait(0);
  assert.equal(findSidecarJob(mgr.getSnapshot(), sidecar.slug)?.npmFailure?.mirrorRetry, true);
  await mgr.retryWithMirror("claude");
  assert.equal(starts.length, 3);

  await mgr.retryWithMirror("codex");
  assert.deepEqual(starts.at(-1), {
    method: "runtime_install_start", args: { preset: "codex", retryWithMirrorFromJobId: "codex" },
  });
  assert.deepEqual(mgr.getSnapshot().results.map(item => item.job.jobId), ["claude", "failed-sidecar", "mirror-runtime"]);

  await mgr.retryWithMirror("failed-sidecar", { inlineHosted: true });
  assert.deepEqual(starts.at(-1), {
    method: "plugin_sidecar_install", args: { slug: sidecar.slug, retryWithMirrorFromJobId: "failed-sidecar" },
  });
  assert.equal(mgr.getSnapshot().inlineHosted, true);
  assert.equal(mgr.getSnapshot().modalOpen, false);
  await mgr.cancelCurrent();
  assert.equal(findSidecarJob(mgr.getSnapshot(), sidecar.slug)?.status, "cancelled");
  assert.deepEqual(starts.map(({ method }) => method), [
    "runtime_install_start", "runtime_install_start", "plugin_sidecar_install", "runtime_install_start", "plugin_sidecar_install",
  ]);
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

test("plugin sidecar install shares global background manager: inline -> minimize to background -> desktop notify -> hydrate & cancel", async (t) => {
  const notifications = [];
  let sidecarJob = {
    jobId: "plugin-sidecar:abc123",
    slug: "agent-wechat",
    platform: "ext:agent-wechat",
    pluginName: "微信（Agent WeChat）",
    pluginShortName: "微信插件",
    command: "wx",
    manager: "npm",
    packageName: "@agent-wechat/cli",
    installScope: "managed",
    commandLine: "npm install --prefix <Keyline 插件隔离目录> @agent-wechat/cli@latest",
    status: "running",
    logs: ["$ npm install --prefix <Keyline 插件隔离目录> @agent-wechat/cli@latest"],
    startedAt: 1000,
  };

  const mgr = createRuntimeInstallManager({
    pollIntervalMs: 15,
    notify: (payload) => notifications.push(payload),
    rpc: async (method) => {
      if (method === "plugin_sidecar_install") return { ...sidecarJob, logs: [...sidecarJob.logs] };
      if (method === "plugin_sidecar_status") {
        return { slug: "agent-wechat", installed: sidecarJob.status === "succeeded", job: { ...sidecarJob, logs: [...sidecarJob.logs] } };
      }
      if (method === "plugin_sidecar_install_cancel") {
        sidecarJob = { ...sidecarJob, status: "cancelled", finishedAt: 2000 };
        return { ...sidecarJob, logs: [...sidecarJob.logs] };
      }
      if (method === "runtime_install_list") return [];
      if (method === "plugin_sidecar_install_list") {
        return sidecarJob.status === "running" ? [{ ...sidecarJob, logs: [...sidecarJob.logs] }] : [];
      }
      return null;
    },
  });
  t.after(() => mgr.dispose());

  // 1. Start inline inside connector onboarding modal (background sidebar banner stays quiet while inline)
  await mgr.startSidecarInstall(
    {
      slug: "agent-wechat",
      platform: "ext:agent-wechat",
      name: "微信（Agent WeChat）",
      shortName: "微信插件",
      command: "wx",
      manager: "npm",
      packageName: "@agent-wechat/cli",
    },
    { openModal: false, inlineHosted: true },
  );
  let snap = mgr.getSnapshot();
  assert.equal(isSidecarRunning(snap, "agent-wechat"), true);
  assert.equal(snap.inlineHosted, true);
  assert.equal(isBackgroundBannerVisible(snap), false);
  assert.equal(findSidecarJob(snap, "agent-wechat")?.jobId, "plugin-sidecar:abc123");

  // 2. Click "后台安装" -> sidebar background card immediately lights up
  mgr.minimizeToBackground();
  snap = mgr.getSnapshot();
  assert.equal(snap.inlineHosted, false);
  assert.equal(snap.backgrounded, true);
  assert.equal(isBackgroundBannerVisible(snap), true);

  // 3. Complete in background -> completion notification navigates to Settings -> Connections
  sidecarJob = {
    ...sidecarJob,
    status: "succeeded",
    detectedVersion: "1.2.3",
    installedPath: "/tmp/sidecar-tools/node_modules/.bin/wx",
    finishedAt: 3500,
  };
  for (let i = 0; i < 30 && mgr.getSnapshot().activeJob?.status === "running"; i += 1) {
    await wait(15);
  }
  snap = mgr.getSnapshot();
  assert.equal(snap.activeJob?.status, "succeeded");
  assert.equal(snap.completionSeq, 1);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, "微信插件 (wx) 安装完成");
  assert.deepEqual(notifications[0].target, {
    section: "settings",
    settingsPage: "connections",
    openRuntimeInstallModal: true,
  });

  // 4. Fresh manager hydrates active running sidecar install from backend and cancels cleanly
  sidecarJob = { ...sidecarJob, status: "running", finishedAt: undefined };
  let cancelCalled = false;
  const mgr2 = createRuntimeInstallManager({
    pollIntervalMs: 15,
    notify: () => {},
    rpc: async (method) => {
      if (method === "runtime_install_list") return [];
      if (method === "plugin_sidecar_install_list") return [{ ...sidecarJob, logs: [...sidecarJob.logs] }];
      if (method === "plugin_sidecar_status") return { slug: "agent-wechat", job: sidecarJob };
      if (method === "plugin_sidecar_install_cancel") {
        cancelCalled = true;
        return { ...sidecarJob, status: "cancelled", finishedAt: 4000 };
      }
      return null;
    },
  });
  t.after(() => mgr2.dispose());
  await mgr2.hydrateFromBackend();
  assert.equal(isSidecarRunning(mgr2.getSnapshot(), "agent-wechat"), true);
  assert.equal(isBackgroundBannerVisible(mgr2.getSnapshot()), true);
  await mgr2.cancelCurrent();
  assert.equal(cancelCalled, true);
  assert.equal(mgr2.getSnapshot().activeJob, null);
});
