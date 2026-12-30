import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeRuntimeHashForBundle, decideInstallAction, nodeEntitlements } from "./dev-macos.mjs";
import {
  computeStagedUpdatePopoverPosition,
  describeStagedUpdateBanner,
  formatPlannedRestartResumeWhisper,
} from "../src/panels/staged-update-presentation.ts";

test("macOS Node gets only its target V8 and native-addon entitlements", () => {
  for (const [target, key] of [["x86_64-apple-darwin", "allow-unsigned-executable-memory"], ["aarch64-apple-darwin", "allow-jit"]]) {
    const plist = readFileSync(nodeEntitlements(target), "utf8");
    assert.deepEqual(
      [...plist.matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map(match => match[1]),
      ["com.apple.security.cs." + key, "com.apple.security.cs.disable-library-validation"],
    );
  }
  const host = readFileSync(new URL("../src-tauri/entitlements/app.plist", import.meta.url), "utf8");
  assert.doesNotMatch(host, /allow-unsigned-executable-memory|allow-jit|disable-library-validation/);
});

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
    .update("console.log('mcp1');");
  assert.equal(actual, expected.copy().digest("hex"));

  const npmDir = join(runtimeDir, "npm");
  mkdirSync(npmDir);
  writeFileSync(join(npmDir, ".keyline-node-release"), "22.23.5-darwin");
  writeFileSync(join(npmDir, "package.json"), '{"version":"10.9.9"}');
  assert.equal(computeRuntimeHashForBundle(dir), expected
    .update("\0npm/.keyline-node-release\0")
    .update("22.23.5-darwin")
    .update("\0npm/package.json\0")
    .update('{"version":"10.9.9"}')
    .digest("hex"));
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
  assert.equal(busyCopy.tone, "busy");
  assert.equal(busyCopy.stripLabel, "新版本就绪");
  assert.equal(busyCopy.stripTag, "1 项");
  assert.equal(busyCopy.title, "新版本已就绪");
  assert.equal(busyCopy.versionMeta, "开发版 · 3e56058");
  assert.equal(busyCopy.statusBadge, "1 项进行中");
  assert.match(busyCopy.detail, /1 项进行中/);
  assert.match(busyCopy.explanation, /自动续跑/);
  assert.deepEqual(busyCopy.activeItems, [
    { id: "m1", kind: "matter", kindLabel: "任务", title: "生成季度报告" },
  ]);
  assert.match(busyCopy.tooltip, /3e56058/);
  assert.match(busyCopy.tooltip, /生成季度报告/);
  assert.equal(busyCopy.applyLabel, "中断并更新");
  assert.equal(busyCopy.drainLabel, "空闲时更新");
  assert.equal(busyCopy.showDrainButton, true);
  assert.equal(busyCopy.draining, false);

  const brokerSafeCopy = describeStagedUpdateBanner({
    stagedUpdate: baseStaged,
    workStatus: {
      ...baseWork,
      brokerActive: true,
      brokerProtectedRuns: 1,
      activeItems: [
        {
          kind: "matter",
          id: "m-live",
          title: "重构录屏架构",
          startedAt: Date.now() - 20 * 60_000,
          waitingApprovalTitle: "允许 Antigravity CLI: git commit",
          brokerProtected: true,
        },
      ],
    },
    canApplyNow: true,
    readyForDrainSwap: false,
  });
  assert.equal(brokerSafeCopy.visualState, "broker_safe");
  assert.equal(brokerSafeCopy.tone, "success");
  assert.equal(brokerSafeCopy.stripTag, "保活直切");
  assert.equal(brokerSafeCopy.statusBadge, "进程保活中");
  assert.equal(brokerSafeCopy.applyLabel, "无感更新重启");
  assert.equal(brokerSafeCopy.drainLabel, "空闲时更新");
  assert.equal(brokerSafeCopy.showDrainButton, true);
  assert.equal(brokerSafeCopy.activeItems[0]?.brokerProtected, true);
  assert.equal(brokerSafeCopy.activeItems[0]?.waitingApproval, true);
  assert.deepEqual(brokerSafeCopy.activeItems[0]?.tags, [
    { kind: "approval", label: "待审批", tone: "warning" },
  ]);
  assert.equal(brokerSafeCopy.activeItems[0]?.metaLabel, "待审批");
  assert.doesNotMatch(brokerSafeCopy.activeItems[0]?.metaLabel ?? "", /保活|分钟/);

  const waitingApprovalBusyCopy = describeStagedUpdateBanner({
    stagedUpdate: baseStaged,
    workStatus: {
      ...baseWork,
      activeItems: [
        {
          kind: "matter",
          id: "m-wait",
          title: "执行构建测试",
          startedAt: Date.now() - 5 * 60_000,
          waitingApprovalTitle: "允许执行 cargo test",
        },
      ],
    },
    canApplyNow: true,
    readyForDrainSwap: false,
  });
  assert.equal(waitingApprovalBusyCopy.visualState, "busy");
  assert.equal(waitingApprovalBusyCopy.statusBadge, "1 项待审批");
  assert.equal(waitingApprovalBusyCopy.activeItems[0]?.metaLabel, "待审批");

  const releaseCopy = describeStagedUpdateBanner({
    stagedUpdate: { ...baseStaged, source: "release_updater", version: "0.5.0" },
    workStatus: { ...baseWork, busy: false, activeBackgroundRuns: 0, activeItems: [] },
    canApplyNow: true,
    readyForDrainSwap: true,
  });
  assert.equal(releaseCopy.visualState, "ready");
  assert.equal(releaseCopy.tone, "accent");
  assert.equal(releaseCopy.stripLabel, "新版本就绪");
  assert.equal(releaseCopy.stripTag, "可更新");
  assert.equal(releaseCopy.title, "新版 v0.5.0 就绪");
  assert.equal(releaseCopy.versionMeta, "正式版 v0.5.0");
  assert.equal(releaseCopy.statusBadge, "空闲可切换");
  assert.match(releaseCopy.detail, /v0\.5\.0/);

  const drainCopy = describeStagedUpdateBanner({
    stagedUpdate: baseStaged,
    workStatus: { ...baseWork, drainMode: true },
    canApplyNow: true,
    readyForDrainSwap: false,
  });
  assert.equal(drainCopy.visualState, "draining");
  assert.equal(drainCopy.tone, "draining");
  assert.equal(drainCopy.stripLabel, "待空闲更新");
  assert.equal(drainCopy.stripTag, "1 项");
  assert.equal(drainCopy.statusBadge, "等待 1 项");
  assert.equal(drainCopy.applyLabel, "中断并更新");
  assert.equal(drainCopy.drainLabel, "取消等待");
  assert.equal(drainCopy.draining, true);
  assert.match(drainCopy.detail, /等待当前 1 项完成/);

  const drainBrokerCopy = describeStagedUpdateBanner({
    stagedUpdate: baseStaged,
    workStatus: { ...baseWork, drainMode: true, brokerActive: true, brokerProtectedRuns: 1 },
    canApplyNow: true,
    readyForDrainSwap: false,
  });
  assert.equal(drainBrokerCopy.visualState, "draining");
  assert.equal(drainBrokerCopy.applyLabel, "无感更新重启");

  const uiOnlyCopy = describeStagedUpdateBanner({
    stagedUpdate: { ...baseStaged, uiOnly: true },
    workStatus: baseWork,
    canApplyNow: true,
    readyForDrainSwap: true,
  });
  assert.equal(uiOnlyCopy.visualState, "ui_only");
  assert.equal(uiOnlyCopy.tone, "success");
  assert.equal(uiOnlyCopy.stripLabel, "界面更新");
  assert.equal(uiOnlyCopy.stripTag, "免重启");
  assert.equal(uiOnlyCopy.statusBadge, "0 中断热切");
  assert.equal(uiOnlyCopy.showDrainButton, false);
  assert.match(uiOnlyCopy.detail, /1 项后台保持运行/);

  const browserBusyCopy = describeStagedUpdateBanner({
    stagedUpdate: { ...baseStaged, uiOnly: true },
    workStatus: {
      ...baseWork,
      uiCoupledBusy: true,
      activeBrowserTabs: 1,
      activeItems: [{ kind: "browser", id: "b1", title: "Google Docs" }],
    },
    canApplyNow: true,
    readyForDrainSwap: false,
  });
  assert.equal(browserBusyCopy.visualState, "busy");
  assert.equal(browserBusyCopy.stripLabel, "界面更新");
  assert.equal(browserBusyCopy.stripTag, "网页中");
  assert.equal(browserBusyCopy.statusBadge, "网页会话中");
  assert.deepEqual(browserBusyCopy.activeItems, [
    {
      id: "b1",
      kind: "browser",
      kindLabel: "网页",
      title: "Google Docs",
      tags: [{ kind: "browser", label: "浏览器", tone: "info" }],
      metaLabel: "浏览器",
    },
  ]);

  const mergedOccupanciesCopy = describeStagedUpdateBanner({
    stagedUpdate: baseStaged,
    workStatus: {
      ...baseWork,
      uiCoupledBusy: true,
      activeBrowserTabs: 1,
      runningAsyncCommands: 1,
      activeItems: [
        {
          kind: "matter",
          id: "m-browser",
          title: "排查飞书多维表格同步异常",
          occupancies: ["browser", "async_command"],
        },
        {
          kind: "matter",
          id: "m-takeover",
          title: "确认 FDE 控制台配置",
          occupancies: ["browser_takeover", "browser"],
        },
      ],
    },
    canApplyNow: true,
    readyForDrainSwap: false,
  });
  assert.equal(mergedOccupanciesCopy.visualState, "busy");
  assert.equal(mergedOccupanciesCopy.footerHint, "");
  assert.deepEqual(mergedOccupanciesCopy.activeItems[0]?.tags, [
    { kind: "browser", label: "浏览器", tone: "info" },
    { kind: "async_command", label: "命令", tone: "neutral" },
  ]);
  assert.deepEqual(mergedOccupanciesCopy.activeItems[1]?.tags, [
    { kind: "browser_takeover", label: "待接管", tone: "warning" },
  ]);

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

  assert.equal(
    formatPlannedRestartResumeWhisper({
      checkpointId: "c2",
      reason: "update_restart",
      resumedCount: 0,
      reattachedLiveRunsCount: 2,
      reattachedAsyncCommandCount: 0,
      failedCount: 0,
      completedAt: Date.now(),
    }),
    "Keyline 已更新完成：已无感接管 2 项运行中任务",
  );
});

test("computeStagedUpdatePopoverPosition opens upward in place from sidebar footer and clamps safely", () => {
  const desktop = computeStagedUpdatePopoverPosition(
    { left: 18, right: 174, top: 678, bottom: 708, width: 156, height: 30 },
    { width: 1200, height: 800 },
  );
  assert.equal(desktop.placement, "up");
  assert.equal(desktop.left, 18);
  assert.equal(desktop.width, 312);
  assert.equal(desktop.bottom, 130);
  assert.equal(desktop.maxHeight, 420);

  const narrow = computeStagedUpdatePopoverPosition(
    { left: 18, right: 174, top: 400, bottom: 430, width: 156, height: 30 },
    { width: 280, height: 500 },
  );
  assert.equal(narrow.placement, "up");
  assert.equal(narrow.width, 256);
  assert.equal(narrow.left, 12);

  const nearTop = computeStagedUpdatePopoverPosition(
    { left: 18, right: 174, top: 48, bottom: 78, width: 156, height: 30 },
    { width: 1200, height: 800 },
  );
  assert.equal(nearTop.placement, "down");
  assert.equal(nearTop.top, 86);
});

test("dev updater never replaces a new stage or a dismissed update, and respects the build lock",
  {skip:process.platform !== "darwin"}, t=>{
  const dir=mkdtempSync(join(tmpdir(),"keyline-dev-swap-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const rust=readFileSync(new URL("../src-tauri/src/updater.rs",import.meta.url),"utf8");
  const script=rust.match(/const MACOS_SWAP_SCRIPT: &str = r#"([\s\S]*?)"#;/)[1];
  const dev=readFileSync(new URL("./dev-macos.mjs",import.meta.url),"utf8");
  assert.doesNotMatch(script,/open -n/);
  assert.doesNotMatch(dev,/open", \["-n"/);
  const lock=join(dir,".keyline-dev-build.lock");
  const stage=join(dir,".Keyline Dev.staged.app");
  const target=join(dir,"Keyline Dev.app");
  const backup=join(dir,"Previous.app");
  const manifest=join(dir,"staged-update.json");
  mkdirSync(stage);
  mkdirSync(target);
  writeFileSync(join(target,"version"),"installed");
  writeFileSync(join(stage,"version"),"original");
  const inode=String(statSync(stage).ino);
  const attempt=(id="original",expected=inode,contended=false)=>{
    const args=["-k","-t","0",lock,"/bin/sh","-c",script,"swap","99999999",
      stage,target,backup,manifest,"","1",id,expected];
    const out=spawnSync("/usr/bin/lockf",contended ? ["-k","-t","0",lock,"/usr/bin/lockf",...args] : args,
      {timeout:3000,encoding:"utf8"});
    assert.ifError(out.error);
    return out.status;
  };
  assert.equal(attempt(),1);
  writeFileSync(manifest,JSON.stringify({updateId:"replacement"}));
  assert.equal(attempt(),1);
  renameSync(stage,join(dir,"retired"));
  mkdirSync(stage);
  writeFileSync(join(stage,"version"),"replacement");
  assert.equal(attempt("replacement"),1);
  const current=String(statSync(stage).ino);
  assert.equal(attempt("replacement",current,true),75);
  assert.equal(readFileSync(join(target,"version"),"utf8"),"installed");
  assert.equal(readFileSync(join(stage,"version"),"utf8"),"replacement");
  assert.equal(existsSync(backup),false);
  assert.equal(attempt("replacement",current),0);
  assert.equal(readFileSync(join(target,"version"),"utf8"),"replacement");
  assert.equal(existsSync(manifest),false);
  assert.equal(existsSync(stage),false);
});
