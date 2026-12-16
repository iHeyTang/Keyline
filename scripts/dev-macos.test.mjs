import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeRuntimeHashForBundle, decideInstallAction } from "./dev-macos.mjs";
import {
  describeStagedUpdateBanner,
  formatPlannedRestartResumeWhisper,
} from "../src/panels/staged-update-presentation.ts";

test("dev-macos decideInstallAction routes idle, UI-only, busy, browser-busy, stage, and force-restart cases cleanly", () => {
  // 1. Not running -> direct install
  assert.deepEqual(
    decideInstallAction({
      runningPids: [],
      workStatus: null,
      runningRuntimeHash: null,
      incomingRuntimeHash: "h1",
      forceStage: false,
      forceRestart: false,
    }),
    { action: "direct_install", uiOnly: false },
  );

  // 2. Running, same runtime hash (UI-only), active agent tasks but NO active browser -> 0-interruption UI hot-swap!
  assert.deepEqual(
    decideInstallAction({
      runningPids: [1234],
      workStatus: { busy: true, uiCoupledBusy: false },
      runningRuntimeHash: "h1",
      incomingRuntimeHash: "h1",
      forceStage: false,
      forceRestart: false,
    }),
    { action: "ui_only_swap", uiOnly: true },
  );

  // 3. Running, same runtime hash (UI-only), WITH active browser tab -> stage instead of killing browser WebView!
  assert.deepEqual(
    decideInstallAction({
      runningPids: [1234],
      workStatus: { busy: true, uiCoupledBusy: true },
      runningRuntimeHash: "h1",
      incomingRuntimeHash: "h1",
      forceStage: false,
      forceRestart: false,
    }),
    { action: "stage", uiOnly: true },
  );

  // 4. Running, runtime hash changed, agent is BUSY -> stage without interrupting!
  assert.deepEqual(
    decideInstallAction({
      runningPids: [1234],
      workStatus: { busy: true, uiCoupledBusy: false },
      runningRuntimeHash: "h1",
      incomingRuntimeHash: "h2",
      forceStage: false,
      forceRestart: false,
    }),
    { action: "stage", uiOnly: false },
  );

  // 5. Running, runtime hash changed, agent is IDLE -> graceful restart swap!
  assert.deepEqual(
    decideInstallAction({
      runningPids: [1234],
      workStatus: { busy: false, uiCoupledBusy: false },
      runningRuntimeHash: "h1",
      incomingRuntimeHash: "h2",
      forceStage: false,
      forceRestart: false,
    }),
    { action: "graceful_restart_swap", uiOnly: false },
  );

  // 6. Explicit --stage always stages even when idle.
  assert.deepEqual(
    decideInstallAction({
      runningPids: [1234],
      workStatus: { busy: false, uiCoupledBusy: false },
      runningRuntimeHash: "h1",
      incomingRuntimeHash: "h2",
      forceStage: true,
      forceRestart: false,
    }),
    { action: "stage", uiOnly: false },
  );

  // 7. Explicit --force-restart performs planned restart swap when runtime changed.
  assert.deepEqual(
    decideInstallAction({
      runningPids: [1234],
      workStatus: { busy: true, uiCoupledBusy: false },
      runningRuntimeHash: "h1",
      incomingRuntimeHash: "h2",
      forceStage: false,
      forceRestart: true,
    }),
    { action: "planned_restart_swap", uiOnly: false },
  );
});

test("computeRuntimeHashForBundle matches Rust updater.rs SHA-256 contract byte-for-byte", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-hash-parity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtimeDir = join(dir, "Contents", "Resources", "raycast-runtime");
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(join(runtimeDir, "agent-runner.mjs"), "console.log('v1');");
  writeFileSync(join(runtimeDir, "mcp-stdio-bridge.mjs"), "console.log('mcp1');");

  const actual = computeRuntimeHashForBundle(dir);
  const expected = createHash("sha256")
    .update("agent-runner.mjs\0")
    .update("console.log('v1');")
    .update("\0mcp-stdio-bridge.mjs\0")
    .update("console.log('mcp1');")
    .digest("hex");
  assert.equal(actual, expected);
});

test("StagedUpdateBanner copy helpers describe busy, drain, UI-only, release, and auto-resume whisper accurately", () => {
  const baseStaged = {
    updateId: "u1",
    stagedBundlePath: "/tmp/.Keyline Dev.staged.app",
    targetBundlePath: "/tmp/Keyline Dev.app",
    bundleId: "dev.keyline.launcher.dev",
    version: "0.4.0",
    revision: "3e5605899999",
    agentRuntimeHash: "h2",
    uiOnly: false,
    stagedAt: Date.now(),
    source: "dev_build",
  };
  const baseWork = {
    busy: true,
    uiCoupledBusy: false,
    activeForegroundRuns: 0,
    activeBackgroundRuns: 1,
    activeZeroTokenTasks: 0,
    runningAsyncCommands: 0,
    activeBrowserTabs: 0,
    awaitingBrowserTakeovers: 0,
    activeItems: [{ kind: "matter", id: "m1", title: "生成季度报告" }],
    drainMode: false,
    stagedUpdate: baseStaged,
  };

  const busyCopy = describeStagedUpdateBanner({
    stagedUpdate: baseStaged,
    workStatus: baseWork,
    canApplyNow: true,
    readyForDrainSwap: false,
  });
  assert.equal(busyCopy.visualState, "busy");
  assert.equal(busyCopy.title, "新版本已就绪");
  assert.match(busyCopy.detail, /1 项进行中/);
  assert.match(busyCopy.tooltip, /3e56058/);
  assert.match(busyCopy.tooltip, /生成季度报告/);
  assert.equal(busyCopy.showDrainButton, true);
  assert.equal(busyCopy.draining, false);

  const releaseCopy = describeStagedUpdateBanner({
    stagedUpdate: { ...baseStaged, source: "release_updater", version: "0.5.0" },
    workStatus: { ...baseWork, busy: false, activeBackgroundRuns: 0, activeItems: [] },
    canApplyNow: true,
    readyForDrainSwap: true,
  });
  assert.equal(releaseCopy.visualState, "ready");
  assert.equal(releaseCopy.title, "新版 v0.5.0 就绪");
  assert.match(releaseCopy.detail, /v0\.5\.0/);

  const drainCopy = describeStagedUpdateBanner({
    stagedUpdate: baseStaged,
    workStatus: { ...baseWork, drainMode: true },
    canApplyNow: true,
    readyForDrainSwap: false,
  });
  assert.equal(drainCopy.visualState, "draining");
  assert.equal(drainCopy.draining, true);
  assert.match(drainCopy.detail, /等待当前 1 项完成/);

  const uiOnlyCopy = describeStagedUpdateBanner({
    stagedUpdate: { ...baseStaged, uiOnly: true },
    workStatus: baseWork,
    canApplyNow: true,
    readyForDrainSwap: true,
  });
  assert.equal(uiOnlyCopy.visualState, "ui_only");
  assert.equal(uiOnlyCopy.showDrainButton, false);
  assert.match(uiOnlyCopy.detail, /1 项后台保持运行/);

  assert.equal(
    formatPlannedRestartResumeWhisper({
      checkpointId: "c1",
      reason: "update_restart",
      resumedCount: 2,
      reattachedAsyncCommandCount: 1,
      failedCount: 0,
      completedAt: Date.now(),
    }),
    "Keyline 已更新完成：已自动续跑 2 项任务，已重新接管 1 条后台命令",
  );
});
