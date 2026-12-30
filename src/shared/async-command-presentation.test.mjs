import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { describeSidebarAppUpdate, describeStagedUpdateBanner } from "../panels/staged-update-presentation.ts";
import { fileURLToPath } from "node:url";
import { isCallerRoleAllowedForWorkspaceRpc } from "../../packages/agent/rpc-acl.ts";
import { resetLocaleForTest, setLocaleForTest } from "./i18n.ts";
import {
  buildAsyncCommandDockSummary,
  formatAsyncByteSize,
  formatAsyncElapsed,
  formatAsyncTimeoutLimit,
} from "./async-command-presentation.ts";

test("async command presentation formatters produce clear Chinese elapsed, timeout, and byte labels", () => {
  assert.equal(formatAsyncElapsed(0), "0 秒");
  assert.equal(formatAsyncElapsed(42_900), "42 秒");
  assert.equal(formatAsyncElapsed(108_000), "1 分 48 秒");
  assert.equal(formatAsyncElapsed(120_000), "2 分钟");
  assert.equal(formatAsyncElapsed(3_900_000), "1 小时 5 分");

  assert.equal(formatAsyncTimeoutLimit(45), "45 秒");
  assert.equal(formatAsyncTimeoutLimit(1_800), "30 分钟");
  assert.equal(formatAsyncTimeoutLimit(5_400), "1 小时 30 分");

  assert.equal(formatAsyncByteSize(0), "0 B");
  assert.equal(formatAsyncByteSize(512), "512 B");
  assert.equal(formatAsyncByteSize(2_048), "2.0 KB");
});

test("buildAsyncCommandDockSummary clearly conveys auto-wakeup continuity for single and multiple jobs", () => {
  const cmd1 = {
    jobId: "acmd_24aa8bebf3",
    label: "BU1 完结校验 → 触发 BU5",
    command: "node deploy.mjs",
    cwd: "/tmp",
    agentId: "agent:dev",
    channelId: "channel:general",
    startedAt: 5_000,
    timeoutSec: 1_800,
    logPath: "/tmp/acmd_24aa8bebf3.log",
    outputBytes: 0,
    wakeOnComplete: true,
  };
  const single = buildAsyncCommandDockSummary([cmd1], "superun 开发工程师");
  assert.equal(single.headline, "后台执行中 · BU1 完结校验 → 触发 BU5");
  assert.equal(single.wakeBadge, "完成后自动唤醒");
  assert.equal(single.wakeCount, 1);
  assert.equal(single.oldestStartedAt, 5_000);

  const singleNoPartner = buildAsyncCommandDockSummary([cmd1]);
  assert.equal(singleNoPartner.wakeBadge, "完成后自动唤醒");

  const manual = buildAsyncCommandDockSummary([{ ...cmd1, wakeOnComplete: false }], "superun 开发工程师");
  assert.equal(manual.wakeBadge, "不自动唤醒");

  const multi = buildAsyncCommandDockSummary([cmd1, { ...cmd1, jobId: "acmd_2", startedAt: 2_000 }], "幕僚长");
  assert.match(multi.headline, /后台执行中（2 项）/);
  assert.equal(multi.wakeBadge, "完成后自动唤醒");
  assert.equal(multi.oldestStartedAt, 2_000);

  const multiManual = buildAsyncCommandDockSummary([
    { ...cmd1, wakeOnComplete: false },
    { ...cmd1, jobId: "acmd_2", wakeOnComplete: false, startedAt: 2_000 },
  ]);
  assert.equal(multiManual.wakeBadge, "不自动唤醒");
  assert.equal(multiManual.wakeCount, 0);

  try {
    setLocaleForTest("en-US");
    const enSingle = buildAsyncCommandDockSummary([cmd1], "Chief of Staff");
    assert.equal(enSingle.wakeBadge, "Auto-wake when done");
    const enManual = buildAsyncCommandDockSummary([{ ...cmd1, wakeOnComplete: false }], "Chief of Staff");
    assert.equal(enManual.wakeBadge, "No auto-wake");
    const enMulti = buildAsyncCommandDockSummary([cmd1, { ...cmd1, jobId: "acmd_2", startedAt: 2_000 }], "Chief of Staff");
    assert.equal(enMulti.wakeBadge, "Auto-wake when done");
  } finally {
    resetLocaleForTest();
  }
});

test("ActiveAsyncCommandDock and Tauri RPC allowlist are wired across Matter, Direct Chat, and Rust bridge", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const dockSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ActiveAsyncCommandDock.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const wsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");

  assert.doesNotMatch(dockSrc, /自动唤醒\s*\{partner\}|不会自动唤醒伙伴|automatically wake\s*(?:\{partner\}|the Partner)/i);
  assert.match(xraySrc, /<ActiveAsyncCommandDock/);
  assert.match(wsSrc, /<ActiveAsyncCommandDock/);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("workspace", "async_command_status"), true);
  assert.equal(isCallerRoleAllowedForWorkspaceRpc("workspace", "async_command_cancel"), true);
});

test("Updates warn about unprotected Windows commands, while UI-only swaps and protected commands keep their original behavior", () => {
  const command = { kind: "async_command", title: "构建", id: "acmd_123", brokerProtected: false };
  const snapshot = {
    stagedUpdate: { version: "0.4.0", uiOnly: false },
    workStatus: {
      busy: true, activeItems: [command], runningAsyncCommands: 1,
      activeForegroundRuns: 0, activeBackgroundRuns: 0, activeZeroTokenTasks: 0, uiCoupledBusy: false,
    },
  };
  const busy = describeStagedUpdateBanner(snapshot);
  assert.equal(busy.visualState, "busy");
  assert.match(busy.explanation, /空闲时更新.*避免重复执行/);
  snapshot.workStatus.drainMode = true;
  assert.match(describeStagedUpdateBanner(snapshot).applyTooltip, /避免重复执行/);
  snapshot.workStatus.drainMode = false;
  snapshot.stagedUpdate.uiOnly = true;
  assert.equal(describeStagedUpdateBanner(snapshot).visualState, "ui_only");
  snapshot.stagedUpdate.uiOnly = false;
  command.brokerProtected = true;
  assert.equal(describeStagedUpdateBanner(snapshot).visualState, "broker_safe");

  const mergedUnprotected = describeStagedUpdateBanner({
    stagedUpdate: { version: "0.4.0", uiOnly: false },
    workStatus: {
      busy: true,
      activeItems: [{ kind: "matter", id: "m-win", title: "构建发布", occupancies: ["async_command"], unprotectedCommandCount: 1, brokerProtected: false }],
      runningAsyncCommands: 1,
      activeForegroundRuns: 0,
      activeBackgroundRuns: 1,
      activeZeroTokenTasks: 0,
      uiCoupledBusy: false,
      brokerProtectedRuns: 1,
    },
  });
  assert.equal(mergedUnprotected.visualState, "busy");
  assert.match(mergedUnprotected.explanation, /空闲时更新.*避免重复执行/);

  const nativeNotice = describeSidebarAppUpdate({
    kind: "native_download",
    version: "0.4.7",
    downloadUrl: "https://example.com/keyline.dmg",
  });
  assert.equal(nativeNotice.visualState, "ready");
  assert.equal(nativeNotice.stripTag, "v0.4.7");
  assert.match(nativeNotice.applyLabel, /下载/);

  const uiOtaNotice = describeSidebarAppUpdate({ kind: "ota_ui", version: "0.4.7" });
  assert.equal(uiOtaNotice.visualState, "ui_only");
  assert.match(uiOtaNotice.applyLabel, /刷新界面/);
});
