import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
  assert.equal(single.wakeBadge, "完成后自动唤醒superun 开发工程师");
  assert.equal(single.wakeCount, 1);
  assert.equal(single.oldestStartedAt, 5_000);

  const manual = buildAsyncCommandDockSummary([{ ...cmd1, wakeOnComplete: false }], "superun 开发工程师");
  assert.equal(manual.wakeBadge, "不自动唤醒");

  const multi = buildAsyncCommandDockSummary([cmd1, { ...cmd1, jobId: "acmd_2", startedAt: 2_000 }], "superun 开发工程师");
  assert.match(multi.headline, /后台执行中（2 项）/);
  assert.equal(multi.oldestStartedAt, 2_000);
});

test("ActiveAsyncCommandDock and Tauri RPC allowlist are wired across Matter, Direct Chat, and Rust bridge", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const wsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const rustSrc = fs.readFileSync(path.join(repoRoot, "src-tauri/src/agent.rs"), "utf8");

  assert.match(xraySrc, /<ActiveAsyncCommandDock/);
  assert.match(wsSrc, /<ActiveAsyncCommandDock/);
  assert.match(rustSrc, /"async_command_status"/);
  assert.match(rustSrc, /"async_command_cancel"/);
});
