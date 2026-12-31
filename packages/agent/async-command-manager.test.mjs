import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AsyncCommandManager,
  buildAsyncCommandTriggerLabel,
  buildAsyncCommandWakeupPrompt,
  formatAsyncCommandDuration,
  stripAnsi,
} from "./async-command-manager.ts";
import { AgentStore } from "./store.ts";
import { DEFAULT_SECRETARY_CHANNEL_ID } from "./protocol.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";
import { AgentEngine } from "./engine.ts";
import { classifyKeylineNativeMcpPermission } from "./runtime-permissions.ts";
import { handleTeamMcpTool } from "./mcp/handlers-team.ts";
import { finishTaskWithReply, startRunForTask } from "./matter-self-organizing-collab-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

async function mcpRpc(url, token, method, params = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json();
}

function parseMcpToolResult(rpcRes) {
  if (rpcRes.error) {
    throw new Error(rpcRes.error.message || JSON.stringify(rpcRes.error));
  }
  const text = rpcRes.result?.content?.[0]?.text ?? "{}";
  if (rpcRes.result?.isError) {
    throw new Error(text);
  }
  return JSON.parse(text);
}

const isWindows = process.platform === "win32";
const longCommand = isWindows ? "ping -n 31 127.0.0.1 >nul" : "sleep 30";

function waitUntil(predicate, timeoutMs = 6_000, intervalMs = 25) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      try {
        const val = predicate();
        if (val) {
          resolve(val);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

test("AsyncCommandManager executes shell command, flushes disk log, strips ANSI, and fires completion callback immediately", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-acmd-unit-"));
  const finished = [];
  const manager = new AsyncCommandManager({
    logDir: join(dir, "logs"),
    onJobFinished: (snap) => finished.push(snap),
  });
  t.after(() => {
    manager.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const started = manager.start({
    command: isWindows ? "echo BUILD_PASSED& echo line-2" : "printf '\\033[32mBUILD_PASSED\\033[0m\\nline-2\\n'",
    label: "快速构建",
    cwd: dir,
    runId: "run-1",
    channelId: "channel:general",
    agentId: "agent:dev",
    wakeNote: "构建通过后继续部署",
  });

  assert.equal(started.status, "running");
  assert.equal(started.label, "快速构建");
  assert.equal(started.wakeOnComplete, true);
  assert.ok(started.jobId.startsWith("acmd_"));

  const pendingPath = join(dir, "logs", "windows-pending-jobs.json");
  if (isWindows) {
    const pending = JSON.parse(readFileSync(pendingPath, "utf8")).jobs[0];
    assert.equal(pending.jobId, started.jobId);
    assert.equal(pending.pid, undefined);
    assert.equal(pending.wakeNote, undefined);
    assert.equal(pending.command, undefined);
  }
  const done = await waitUntil(() => finished[0]);
  assert.equal(existsSync(pendingPath), false);
  assert.equal(done.jobId, started.jobId);
  assert.equal(done.status, "completed");
  assert.equal(done.exitCode, 0);
  assert.ok(done.tailOutput.includes("BUILD_PASSED"));
  assert.equal(done.tailOutput.includes("\x1b["), false, "ANSI codes should be stripped from tailOutput");

  // Full log file must already be flushed on disk when onJobFinished fires
  const diskLog = readFileSync(done.logPath, "utf8");
  assert.ok(diskLog.includes("BUILD_PASSED"));
  assert.ok(diskLog.includes("line-2"));

  const triggerLabel = buildAsyncCommandTriggerLabel(done);
  assert.match(triggerLabel, /后台命令已完成.*快速构建.*退出码 0/);

  const wakeupPrompt = buildAsyncCommandWakeupPrompt(done);
  assert.ok(wakeupPrompt.includes("快速构建"));
  assert.ok(wakeupPrompt.includes("BUILD_PASSED"));
  assert.ok(wakeupPrompt.includes("构建通过后继续部署"));
  assert.ok(wakeupPrompt.includes(done.logPath));

  assert.equal(stripAnsi("\x1b[31merr\x1b[0m"), "err");
  assert.equal(formatAsyncCommandDuration(450), "450ms");
  assert.equal(formatAsyncCommandDuration(125_000), "2m 5s");
});

test("AsyncCommandManager reports failures, enforces timeouts, suppresses wakeup on cancel, and tracks acknowledgement", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-acmd-edge-"));
  const finished = [];
  const manager = new AsyncCommandManager({
    logDir: join(dir, "logs"),
    maxConcurrentPerScope: 2,
    onJobFinished: (snap) => finished.push(snap),
  });
  t.after(() => {
    manager.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1. Non-zero exit code -> failed + wakeup callback
  const failJob = manager.start({
    command: isWindows ? "echo FAIL_REASON 1>&2 & exit /b 7" : "echo FAIL_REASON >&2; exit 7",
    label: "失败测试",
    cwd: dir,
    runId: "run-fail",
    channelId: "ch-1",
    agentId: "agent:dev",
  });
  const failedDone = await waitUntil(() => finished.find((j) => j.jobId === failJob.jobId));
  assert.equal(failedDone.status, "failed");
  assert.equal(failedDone.exitCode, 7);
  assert.ok(failedDone.tailOutput.includes("FAIL_REASON"));
  assert.match(buildAsyncCommandTriggerLabel(failedDone), /后台命令执行失败.*退出码 7/);

  // 2. Timeout terminates stubborn child and wakes agent with timed_out
  const timeoutJob = manager.start({
    command: longCommand,
    label: "超时任务",
    cwd: dir,
    timeoutSec: 1,
    runId: "run-timeout",
    channelId: "ch-2",
    agentId: "agent:dev",
  });
  const timedOutDone = await waitUntil(() => finished.find((j) => j.jobId === timeoutJob.jobId), 5_000);
  assert.equal(timedOutDone.status, "timed_out");
  assert.match(buildAsyncCommandTriggerLabel(timedOutDone), /超时终止/);

  // 3. Explicit cancel kills child and suppresses wakeup; also test per-scope concurrency cap
  const longA = manager.start({
    command: longCommand,
    label: "长任务A",
    cwd: dir,
    runId: "run-cap",
    channelId: "ch-cap",
    agentId: "agent:dev",
  });
  const longB = manager.start({
    command: longCommand,
    label: "长任务B",
    cwd: dir,
    runId: "run-cap",
    channelId: "ch-cap",
    agentId: "agent:dev",
  });
  assert.throws(
    () => manager.start({
      command: longCommand,
      label: "超限任务C",
      cwd: dir,
      runId: "run-cap",
      channelId: "ch-cap",
      agentId: "agent:dev",
    }),
    /上限 2 个/,
  );

  const cancelRes = manager.cancel(longA.jobId, { reason: "不再需要", suppressWakeup: true });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.alreadyFinished, false);
  assert.equal(cancelRes.job?.status, "cancelled");
  manager.cancel(longB.jobId, { suppressWakeup: true });

  // Give OS a moment to deliver close events and verify neither cancelled job triggered wakeup
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(finished.some((j) => j.jobId === longA.jobId || j.jobId === longB.jobId), false);

  // 4. Same-run acknowledgement of terminal job marks wakeAcknowledged = true
  const ackJob = manager.start({
    command: "echo QUICK_ACK",
    label: "快结束任务",
    cwd: dir,
    wakeOnComplete: false,
    runId: "run-ack",
    channelId: "ch-ack",
    agentId: "agent:dev",
  });
  await waitUntil(() => manager.getStatus(ackJob.jobId)?.status === "completed");
  const snap = manager.getStatus(ackJob.jobId, { acknowledgeByRunId: "run-ack" });
  assert.equal(snap?.wakeAcknowledged, true);
  assert.equal(manager.isWakeAcknowledged(ackJob.jobId), true);
});

test("AgentEngine + LocalMcpBridge: async_command_* MCP tools respect safety modes, keep Matter running while waiting, auto-wake on exit, and cancel on Matter stop", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-acmd-engine-"));
  const store = new AgentStore(join(dir, "agent.sqlite"));
  const engine = new AgentEngine(store, async () => ({ ok: true }), () => {});
  t.after(async () => {
    try {
      await engine["mcp"].close();
    } finally {
      engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Permission classifier checks
  assert.equal(classifyKeylineNativeMcpPermission("mcp__keyline__async_command_status", "readonly")?.decision, "allow");
  assert.equal(classifyKeylineNativeMcpPermission("mcp__keyline__async_command_start", "readonly")?.decision, "reject");
  assert.equal(classifyKeylineNativeMcpPermission("mcp__keyline__async_command_cancel", "readonly")?.decision, "reject");
  assert.equal(classifyKeylineNativeMcpPermission("mcp__keyline__async_command_start", "workspace_write")?.decision, "allow");

  const org = store.workspace.listOrganizations()[0];
  const devAgent = store.workspace.upsertAgent({
    orgId: org?.id,
    name: "研发工程师",
    description: "负责构建与发布",
    systemPrompt: "你是研发工程师。",
    executionSafetyMode: "workspace_write",
  });
  const readonlyAgent = store.workspace.upsertAgent({
    orgId: org?.id,
    name: "只读审校员",
    description: "只读审查",
    systemPrompt: "你是只读审校员。",
    executionSafetyMode: "readonly",
  });

  // 1. Readonly partner cannot see or call async_command_start / async_command_cancel, can see async_command_status
  const roIssued = await engine.mcp.issueToken({
    runId: "run-ro-1",
    channelId: "channel:general",
    agentId: readonlyAgent.id,
    role: "member",
    agent: readonlyAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const roTools = (await mcpRpc(roIssued.url, roIssued.token, "tools/list")).result.tools.map((x) => x.name);
  assert.ok(roTools.includes("async_command_status"));
  assert.equal(roTools.includes("async_command_start"), false);
  assert.equal(roTools.includes("async_command_cancel"), false);
  const roStartRes = await mcpRpc(roIssued.url, roIssued.token, "tools/call", {
    name: "async_command_start",
    arguments: { command: "echo hi" },
  });
  assert.equal(roStartRes.result.isError, true);
  assert.equal(JSON.parse(roStartRes.result.content[0].text).code, "policy_denied");

  // 2. External trust scope cannot see or call any async_command_* tool
  const extIssued = await engine.mcp.issueToken({
    runId: "run-ext-1",
    channelId: "channel:general",
    agentId: devAgent.id,
    role: "member",
    agent: devAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "external_group",
  });
  const extTools = (await mcpRpc(extIssued.url, extIssued.token, "tools/list")).result.tools.map((x) => x.name);
  assert.equal(extTools.includes("async_command_start"), false);
  assert.equal(extTools.includes("async_command_status"), false);
  assert.equal(extTools.includes("async_command_cancel"), false);

  // 3. Owner writable Matter: start async command -> turn finishes cleanly -> Matter stays 'running' -> exits -> auto-wakes with followup + system_notice metadata
  const matter = store.createBackgroundTask({
    requestId: "req-acmd-matter-1",
    orgId: org?.id,
    title: "打包并验证发布",
    text: "请执行构建并在完成后验收",
    channelId: "channel:general",
    assigneeAgentId: devAgent.id,
    ownerAgentId: devAgent.id,
    taskKind: "matter",
  });
  const matterIssued = await engine.mcp.issueToken({
    runId: "run-matter-1",
    channelId: "channel:general",
    agentId: devAgent.id,
    taskId: matter.id,
    rootTaskId: matter.id,
    role: "member",
    agent: devAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const ownerTools = (await mcpRpc(matterIssued.url, matterIssued.token, "tools/list")).result.tools.map((x) => x.name);
  assert.ok(ownerTools.includes("async_command_start"));
  assert.ok(ownerTools.includes("async_command_status"));
  assert.ok(ownerTools.includes("async_command_cancel"));

  const startedPayload = parseMcpToolResult(await mcpRpc(matterIssued.url, matterIssued.token, "tools/call", {
    name: "async_command_start",
    arguments: {
      command: isWindows ? "ping -n 2 127.0.0.1 >nul && echo DIST_BUNDLE_OK" : "sleep 0.35 && echo DIST_BUNDLE_OK",
      label: "生产包构建",
      wakeNote: "确认产物无报错后收尾汇报",
    },
  }));
  assert.equal(startedPayload.ok, true);
  assert.equal(startedPayload.job.status, "running");
  assert.match(startedPayload.instruction, /立刻结束本轮/);

  // Listing / inspecting status while running returns the running job with anti-polling note
  const statusWhileRunning = parseMcpToolResult(await mcpRpc(matterIssued.url, matterIssued.token, "tools/call", {
    name: "async_command_status",
    arguments: { jobId: startedPayload.job.jobId },
  }));
  assert.equal(statusWhileRunning.job.status, "running");
  assert.match(String(statusWhileRunning.note ?? ""), /请勿循环轮询/);

  // Simulate originating Matter turn finishing while the host async command is still running:
  // Orchestrator AND read-path MatterSummary / MatterXray / workspace bundle must all keep Matter 'running'
  // (NOT prematurely downgraded to 'completed' / 'needs_review')!
  store.background.updateMatterMeta(matter.id, { status: "completed", finishedAt: Date.now() }, Date.now());
  engine.orchestrator.onTaskRunFinished(matter.id, "completed", "已启动生产包构建，完成后会自动继续。");
  const midMatter = store.background.task(matter.id);
  assert.equal(midMatter.matterPhase, "running", "Matter must stay running while host async command is active");
  assert.equal(midMatter.disposition, "in_progress");
  assert.match(midMatter.bossSummary ?? "", /正在后台执行命令：生产包构建（完成后自动续跑）/);

  // Guard against store.buildMatterSummary / reconcileIdleMatter downgrading live async command Matters
  store.reconcileIdleMatter(matter.id);
  const midXray = engine.handle("matter_xray", { taskId: matter.id });
  assert.equal(midXray.matter.matterPhase, "running", "matter_xray must preserve running phase while async command is active");
  assert.equal(midXray.matter.interactionState, "in_progress");
  assert.equal(midXray.matter.disposition, "in_progress");
  assert.equal(midXray.activeAsyncCommands?.length, 1);
  assert.equal(midXray.activeAsyncCommands?.[0]?.jobId, startedPayload.job.jobId);
  assert.equal(midXray.matter.activeAsyncCommands?.[0]?.label, "生产包构建");

  const midList = engine.handle("matter_list", {});
  const listedMid = midList.find((m) => m.task.id === matter.id);
  assert.equal(listedMid?.matterPhase, "running", "matter_list must preserve running phase while async command is active");
  assert.equal(listedMid?.interactionState, "in_progress");
  assert.equal(listedMid?.activeAsyncCommands?.length, 1);

  const midBundle = engine.handle("channel_workspace_bundle", { channelId: "channel:general" });
  assert.ok(midBundle.activeAsyncCommands.some((c) => c.jobId === startedPayload.job.jobId));
  assert.ok(midBundle.snapshot.activeAsyncCommands.some((c) => c.jobId === startedPayload.job.jobId));
  assert.ok((midBundle.activeRunCounts.byAgent[devAgent.id] ?? 0) >= 1, "activeRunCounts must reflect partner waiting on async command");

  const inspectedViaRpc = engine.handle("async_command_status", { jobId: startedPayload.job.jobId, tailChars: 1000 });
  assert.equal(inspectedViaRpc?.jobId, startedPayload.job.jobId);
  assert.equal(inspectedViaRpc?.status, "running");

  // Wait for the host command to exit and auto-enqueue the wakeup followup
  const followup = await waitUntil(() => {
    const list = store.listFollowupsForMatter(matter.id, false);
    return list.find((f) => f.text.includes(startedPayload.job.jobId));
  }, 5_000);
  assert.equal(store.background.hasTaskByRequestId(`async-cmd:${startedPayload.job.jobId}`), true);
  assert.equal(followup.assigneeAgentId, devAgent.id);
  assert.ok(followup.text.includes("DIST_BUNDLE_OK"));
  assert.ok(followup.text.includes("确认产物无报错后收尾汇报"));
  assert.ok(followup.text.includes(startedPayload.job.logPath));

  const xray = store.getMatterXray(matter.id);
  assert.equal(xray.activeAsyncCommands, undefined, "completed async command must be cleared from activeAsyncCommands");
  const wakeMail = xray.timeline.find(
    (ev) => ev.kind === "mail" && ev.subKind === "boss_instruction" && ev.metadata?.triggerKind === "async_command_completed",
  );
  assert.ok(wakeMail, "wakeup must emit a boss_instruction mail tagged triggerKind=async_command_completed");
  assert.equal(wakeMail.metadata?.asyncCommandStatus, "completed");
  assert.match(String(wakeMail.metadata?.triggerLabel ?? ""), /后台命令已完成.*生产包构建/);

  // 4. Stopping a Matter cancels active async commands immediately and suppresses wakeup
  const matter2 = store.createBackgroundTask({
    requestId: "req-acmd-matter-2",
    orgId: org?.id,
    title: "可取消的长任务",
    text: "测试停止事项时清理后台进程",
    channelId: "channel:general",
    assigneeAgentId: devAgent.id,
    ownerAgentId: devAgent.id,
    taskKind: "matter",
  });
  const matter2Issued = await engine.mcp.issueToken({
    runId: "run-matter-2",
    channelId: "channel:general",
    agentId: devAgent.id,
    taskId: matter2.id,
    rootTaskId: matter2.id,
    role: "member",
    agent: devAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const longPayload = parseMcpToolResult(await mcpRpc(matter2Issued.url, matter2Issued.token, "tools/call", {
    name: "async_command_start",
    arguments: { command: longCommand, label: "可终止构建" },
  }));
  store.background.updateMatterMeta(matter2.id, { status: "completed", matterPhase: "running", disposition: "in_progress" }, Date.now());

  await engine.handle("background_stop", { taskId: matter2.id });
  const stoppedJob = engine.asyncCommands.getStatus(longPayload.job.jobId);
  assert.equal(stoppedJob?.status, "cancelled");
  assert.equal(store.background.task(matter2.id).matterPhase, "cancelled");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(store.listFollowupsForMatter(matter2.id, false).length, 0, "cancelled async command must never enqueue a ghost wakeup");

  // 5. Cancelling a single async command via workspace UI RPC reconciles the Matter back to completed/needs_review
  const matter3 = store.createBackgroundTask({
    requestId: "req-acmd-matter-3",
    orgId: org?.id,
    title: "手动取消单个后台命令",
    text: "测试从状态条单独取消后台命令",
    channelId: "channel:general",
    assigneeAgentId: devAgent.id,
    ownerAgentId: devAgent.id,
    taskKind: "matter",
  });
  const matter3Issued = await engine.mcp.issueToken({
    runId: "run-matter-3",
    channelId: "channel:general",
    agentId: devAgent.id,
    taskId: matter3.id,
    rootTaskId: matter3.id,
    role: "member",
    agent: devAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const cancelRpcPayload = parseMcpToolResult(await mcpRpc(matter3Issued.url, matter3Issued.token, "tools/call", {
    name: "async_command_start",
    arguments: { command: longCommand, label: "发布等待脚本" },
  }));
  store.background.updateMatterMeta(matter3.id, { status: "completed", finishedAt: Date.now() }, Date.now());
  engine.orchestrator.onTaskRunFinished(matter3.id, "completed", "已挂载发布等待脚本");
  assert.equal(engine.handle("matter_xray", { taskId: matter3.id }).matter.matterPhase, "running");

  const cancelRes = engine.handle("async_command_cancel", { jobId: cancelRpcPayload.job.jobId });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.job?.status, "cancelled");
  const afterCancelXray = engine.handle("matter_xray", { taskId: matter3.id });
  assert.equal(afterCancelXray.activeAsyncCommands, undefined);
  assert.equal(afterCancelXray.matter.matterPhase, "completed");
  assert.equal(afterCancelXray.matter.interactionState, "needs_review");
  assert.match(afterCancelXray.matter.bossSummary, /已取消后台命令：发布等待脚本/);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(store.listFollowupsForMatter(matter3.id, false).length, 0);
});

test("team_handoff returns once to the requesting partner after failed and successful async command wakeups", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acmd-relay-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.tickBackground = () => {};
  engine.scheduleMatterOverviewCuration = () => {};
  engine.scheduleMatterTitleGeneration = () => {};
  const org = engine.handle("organization_upsert", { name: "协作测试" });
  const orgOps = engine.handle("organization_upsert", { name: "协作运维测试" });
  const dev = engine.handle("agent_upsert", { orgId: org.id, name: "superun 开发工程师" });
  const ops = engine.handle("agent_upsert", { orgId: orgOps.id, name: "superun 运维工程师" });
  const root = engine.handle("matter_create", {
    orgId: org.id, ownerAgentId: dev.id, title: "双站验收", text: "先核验双站，再继续安装验收。",
  }).task;
  const { channelId } = root;
  const finish = (task, run, reply) => {
    store.saveAssistant(run.id, run.assistantId, reply);
    store.finish(run.id, "completed");
    engine.orchestrator.onTaskRunFinished(task.id, "completed", reply);
  };
  const devRun = startRunForTask(store, root, dev.id, channelId);
  const handoff = await handleTeamMcpTool({
    store, callbacks: { onMatterHandoff: input => engine.orchestrator.dispatchMatterHandoff(input) },
  }, {
    agent: dev, agentId: dev.id, runId: devRun.id, channelId, taskId: root.id, rootTaskId: root.id,
  }, "team_handoff", {
    toAgentId: ops.id, returnToAgentId: dev.id, subject: "双站核验", summary: "核验后交回开发继续安装验收。",
  });
  finish(root, devRun, "已请运维核验双站。");

  const reports = () => store.listSubtasksForMatter(root.id).filter(task =>
    store.background.getTaskRequestId(task.id)?.startsWith("relay:report_back:"));
  async function runCommand(task, command, expectedStatus) {
    assert.equal(task.assigneeAgentId, ops.id);
    const run = startRunForTask(store, task, ops.id, channelId);
    const job = engine.asyncCommands.start({
      command, cwd: dir, runId: run.id, channelId, agentId: ops.id, taskId: task.id, rootTaskId: root.id,
    });
    finish(task, run, "后台核验中。");
    const resumed = await waitUntil(() => store.listFollowupsForMatter(root.id).find(followup =>
      store.background.getTaskRequestId(followup.id) === `async-cmd:${job.jobId}`));
    assert.equal(engine.asyncCommands.getStatus(job.jobId).status, expectedStatus);
    assert.equal(resumed.assigneeAgentId, ops.id);
    assert.equal(reports().length, 0, "defer the report until the partner delivers the final result");
    return resumed;
  }

  const relay = store.background.task(handoff.wokenTaskId);
  const retry = await runCommand(relay, isWindows ? "exit /b 7" : "exit 7", "failed");
  const verified = await runCommand(retry, "echo BOTH_READY", "completed");
  assert.match(verified.text, /BOTH_READY/);
  const reply = "@superun 开发工程师 双站核验通过，请继续安装验收。";
  finishTaskWithReply(store, engine.orchestrator, verified, ops.id, channelId, reply);

  assert.equal(reports().length, 1, "the final wakeup must enqueue exactly one return task without user intervention");
  const [report] = reports();
  assert.equal(report.assigneeAgentId, dev.id);
  assert.ok(report.text.includes(reply));
  assert.deepEqual(engine.orchestrator.selectRunnableTasks().map(({ task }) => task.id), [report.id]);
  assert.equal(store.background.task(root.id).matterPhase, "running");
  finishTaskWithReply(store, engine.orchestrator, report, dev.id, channelId, "安装验收已完成。");
  assert.equal(store.background.task(root.id).matterPhase, "completed");
  assert.equal(reports().length, 1);
  assert.deepEqual(engine.orchestrator.selectRunnableTasks(), []);
});

test("Windows restart retains only a scoped, read-only status without replay, cancellation or auto-wakeup", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-acmd-win-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const jobId = "acmd_012345abcd";
  const job = {
    jobId, label: "构建", cwd: dir, runId: "win-run", channelId: "ch", agentId: "agent",
    rootTaskId: "matter", startedAt: Date.now(), timeoutSec: 300,
    pid: 123456789, command: "unused", wakeOnComplete: true, logPath: "other.log",
  };
  const pending = join(dir, "windows-pending-jobs.json");
  writeFileSync(pending, JSON.stringify({ jobs: [job, { ...job, jobId: "../bad" }] }));
  writeFileSync(join(dir, jobId + ".log"), "构建进行中");
  const finished = [];
  const manager = new AsyncCommandManager({ logDir: dir, onJobFinished: j => finished.push(j) });
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const recovered = manager.reattachPersistedJobs();
    assert.deepEqual(recovered, { reattachedRunning: 0, finalizedOnReattach: 0, jobIds: [], unknownJobIds: [jobId] });
    assert.equal(existsSync(pending), false);
    assert.equal(manager.listJobs().length, 1);
    assert.equal(manager.listJobs({ rootTaskId: "matter" }).length, 1);
    assert.equal(manager.listJobs({ channelId: "unrelated" }).length, 0);
    assert.deepEqual(manager.listActiveSummaries(), []);
    assert.deepEqual(manager.listActiveRunRefs(), []);
    const snap = manager.getStatus(jobId);
    assert.equal(snap.status, "unknown");
    assert.equal(snap.pid, undefined);
    assert.equal(snap.exitCode, undefined);
    assert.equal(snap.finishedAt, undefined);
    assert.equal(snap.command, "");
    assert.equal(snap.wakeOnComplete, false);
    assert.equal(snap.tailOutput, "构建进行中");
    assert.match(snap.error, /避免重复执行/);
    assert.match(buildAsyncCommandTriggerLabel(snap), /待核实/);
    assert.match(buildAsyncCommandWakeupPrompt(snap), /避免重复执行/);
    assert.equal(manager.cancel(jobId).ok, false);
    assert.deepEqual(finished, []);
  } finally {
    Object.defineProperty(process, "platform", platform);
    manager.close();
  }
});

test("A planned restart does not replay interrupted steps with unverified Windows commands", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-acmd-unknown-"));
  let original = new AgentStore(dir, { abnormalExitReason: "none", launchSessionId: "before" });
  let store;
  let engine;
  t.after(() => {
    engine?.close();
    store?.close();
    original?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  seedTestTeam(original.workspace);
  const channelId = DEFAULT_SECRETARY_CHANNEL_ID;
  const agentId = "agent:coder";
  const matter = original.createBackgroundTask({
    requestId: "matter-win", title: "构建", text: "构建", channelId,
    assigneeAgentId: agentId, ownerAgentId: agentId, taskKind: "matter",
  });
  const step = original.begin({ requestId: "step-win", text: "构建", channelId, agentId }, "构建", matter.id);
  const chat = original.begin({ requestId: "chat-win", text: "发布", channelId, agentId }, "发布");
  const checkpoint = original.capturePlannedRestartCheckpoint({ reason: "update_restart", autoResume: true });
  assert.equal(checkpoint.items.length, 2);
  original.close();
  original = undefined;

  const logDir = join(dir, "async-commands");
  mkdirSync(logDir, { recursive: true });
  const meta = { label: "构建", cwd: dir, channelId, agentId, startedAt: Date.now(), timeoutSec: 600 };
  const jobId = "acmd_321fedcba0";
  writeFileSync(join(logDir, "windows-pending-jobs.json"), JSON.stringify({ jobs: [
    { ...meta, runId: step.id, jobId, taskId: matter.id, rootTaskId: matter.id },
    { ...meta, runId: chat.id, jobId: "acmd_321fedcba1" },
  ] }));
  store = new AgentStore(dir, { abnormalExitReason: "app_crash", launchSessionId: "after", previousSessionId: "before" });
  engine = new AgentEngine(store, async () => ({ ok: true }), () => {}, undefined, { plannedResumeDelayMs: 0 });
  const reattach = engine.asyncCommands.reattachPersistedJobs.bind(engine.asyncCommands);
  engine.asyncCommands.reattachPersistedJobs = () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      return reattach();
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  };
  const retried = [];
  engine.send = (input) => retried.push(input);
  store.retryBackgroundTask = (id) => retried.push(id);
  await waitUntil(() => store.getPendingPlannedRestartCheckpoint() === null);
  assert.deepEqual(retried, []);
  assert.equal(engine.handle("async_command_status", { jobId }).status, "unknown");
  assert.equal(engine.handle("async_command_cancel", { jobId }).ok, false);
  assert.equal(engine.getRuntimeWorkStatus().runningAsyncCommands, 0);
  const xray = store.getMatterXray(matter.id);
  const notice = xray.timeline.find(ev => ev.metadata?.systemNotice === "async_command_unknown");
  assert.match(notice?.body ?? "", /避免重复执行/);
  assert.doesNotMatch(xray.matter.bossSummary ?? "", /已取消/);
  assert.equal(store.listFollowupsForMatter(matter.id, false).length, 0);
});

test("matter_prioritize_followup sets an automated-wakeup bossSummary for queued async command wakeups", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-acmd-prio-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ ok: true }), () => {});
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  seedTestTeam(store.workspace);
  const channelId = DEFAULT_SECRETARY_CHANNEL_ID;
  const agentId = "agent:coder";
  const matter = store.createBackgroundTask({
    requestId: "matter-prio-async",
    title: "发布打包",
    text: "执行打包",
    channelId,
    assigneeAgentId: agentId,
    ownerAgentId: agentId,
    taskKind: "matter",
  });
  store.background.updateMatterMeta(matter.id, { status: "running", matterPhase: "running" }, Date.now());

  engine.orchestrator.instructMatter(
    matter.id,
    "【Keyline 异步后台命令完成通知】\n\n- 任务标签：Glow 正式打包（jobId: acmd_prio1）\n\n- 执行结果：成功完成（exitCode=0），总耗时 12s",
    [],
    {
      deferTick: true,
      requestId: "async-cmd:acmd_prio1",
      assigneeAgentId: agentId,
      titlePrefix: "命令完成续跑",
      triggerMeta: {
        triggerKind: "async_command_completed",
        triggerLabel: "后台命令已完成（Glow 正式打包，退出码 0，耗时 12s），已自动续跑",
        asyncCommandJobId: "acmd_prio1",
        asyncCommandLabel: "Glow 正式打包",
        asyncCommandStatus: "completed",
        asyncCommandExitCode: 0,
      },
    },
  );

  const [queuedWake] = store.listFollowupsForMatter(matter.id, false);
  assert.equal(queuedWake?.status, "queued");

  // Prevent background tick from spawning a real runtime while asserting bossSummary
  engine.tickBackground = () => {};
  engine.handle("matter_prioritize_followup", { taskId: queuedWake.id });

  const updatedMatter = store.background.task(matter.id);
  assert.equal(updatedMatter.bossSummary, "已提前续跑异步唤醒通知，正在执行…");
});

test("defers Matter async command wakeup while originating or same-partner run is active so status inspection prevents duplicate stub turns", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-acmd-dedup-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ ok: true }), () => {});
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  seedTestTeam(store.workspace);
  const channelId = DEFAULT_SECRETARY_CHANNEL_ID;
  const devAgent = store.workspace.listAgents().find((a) => a.id === "agent:coder") ?? store.workspace.listAgents()[0];
  assert.ok(devAgent);

  // Prevent tickBackground from launching real external runtimes during unit assertion
  engine.tickBackground = () => {};

  const fastCmd = isWindows ? "echo DONE_FAST" : "echo DONE_FAST";

  // 1. Command finishes while originating Matter run is STILL active -> deferred until run ends.
  //    Originating run calls `async_command_status` -> marks acknowledged -> zero duplicate followup!
  const matter1 = store.createBackgroundTask({
    requestId: "req-acmd-dedup-1",
    title: "同轮查看不重复唤醒",
    text: "构建并汇报",
    channelId,
    assigneeAgentId: devAgent.id,
    ownerAgentId: devAgent.id,
    taskKind: "matter",
  });
  const runId1 = "run-dedup-1";
  engine.backgroundRuns.set(runId1, {
    id: runId1,
    assistantId: "asst-1",
    channelId,
    agentId: devAgent.id,
    phase: "tool",
    startedAt: Date.now(),
    stopRequested: false,
    backgroundTaskId: matter1.id,
    rootTaskId: matter1.id,
  });
  const issued1 = await engine.mcp.issueToken({
    runId: runId1,
    channelId,
    agentId: devAgent.id,
    taskId: matter1.id,
    rootTaskId: matter1.id,
    role: "member",
    agent: devAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const started1 = parseMcpToolResult(await mcpRpc(issued1.url, issued1.token, "tools/call", {
    name: "async_command_start",
    arguments: { command: fastCmd, label: "Dev 打包校验" },
  }));
  const jobId1 = started1.job.jobId;

  // Wait until process exits and manager finalizes the job
  await waitUntil(() => engine.asyncCommands.getStatus(jobId1)?.status === "completed", 4_000);
  assert.equal(
    store.listFollowupsForMatter(matter1.id, false).length,
    0,
    "wakeup must be deferred while originating Matter run is still active",
  );
  assert.equal(engine.asyncCommands.getStatus(jobId1)?.wakeTriggered, false);

  // Originating run inspects the completed job via MCP `async_command_status`
  const status1 = parseMcpToolResult(await mcpRpc(issued1.url, issued1.token, "tools/call", {
    name: "async_command_status",
    arguments: { jobId: jobId1 },
  }));
  assert.equal(status1.job.status, "completed");
  assert.equal(status1.job.wakeAcknowledged, true);

  // Originating run ends -> flushing deferred wakeups sees wakeAcknowledged=true -> NO duplicate wakeup!
  engine.backgroundRuns.delete(runId1);
  const flushed1 = engine.flushDeferredMatterAsyncWakeups(runId1, { deferTick: true });
  assert.equal(flushed1, false);
  assert.equal(store.listFollowupsForMatter(matter1.id, false).length, 0, "acknowledged job must not enqueue a redundant followup");

  // 2. Same-partner follow-up run inspecting an earlier run's finished job via `listJobs` (no jobId)
  //    also acknowledges it and suppresses redundant wakeup.
  const runId2a = "run-dedup-2a";
  const runId2b = "run-dedup-2b";
  const matter2 = store.createBackgroundTask({
    requestId: "req-acmd-dedup-2",
    title: "并行命令跨轮查看去重",
    text: "构建两项产物",
    channelId,
    assigneeAgentId: devAgent.id,
    ownerAgentId: devAgent.id,
    taskKind: "matter",
  });
  engine.backgroundRuns.set(runId2b, {
    id: runId2b,
    assistantId: "asst-2b",
    channelId,
    agentId: devAgent.id,
    phase: "tool",
    startedAt: Date.now(),
    stopRequested: false,
    backgroundTaskId: "followup-2b",
    rootTaskId: matter2.id,
  });
  const issued2a = await engine.mcp.issueToken({
    runId: runId2a,
    channelId,
    agentId: devAgent.id,
    taskId: matter2.id,
    rootTaskId: matter2.id,
    role: "member",
    agent: devAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const issued2b = await engine.mcp.issueToken({
    runId: runId2b,
    channelId,
    agentId: devAgent.id,
    taskId: "followup-2b",
    rootTaskId: matter2.id,
    role: "member",
    agent: devAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const started2 = parseMcpToolResult(await mcpRpc(issued2a.url, issued2a.token, "tools/call", {
    name: "async_command_start",
    arguments: { command: fastCmd, label: "次级回归" },
  }));
  const jobId2 = started2.job.jobId;
  await waitUntil(() => engine.asyncCommands.getStatus(jobId2)?.status === "completed", 4_000);
  assert.equal(store.listFollowupsForMatter(matter2.id, false).length, 0, "must defer to active same-partner run on the same Matter");

  const listed2 = parseMcpToolResult(await mcpRpc(issued2b.url, issued2b.token, "tools/call", {
    name: "async_command_status",
    arguments: {},
  }));
  assert.equal(listed2.jobs.find((j) => j.jobId === jobId2)?.wakeAcknowledged, true);
  engine.backgroundRuns.delete(runId2b);
  assert.equal(engine.flushDeferredMatterAsyncWakeups(runId2b, { deferTick: true }), false);
  assert.equal(store.listFollowupsForMatter(matter2.id, false).length, 0);

  // 3. Unacknowledged fast command finishing while originating run is still active MUST still wake once run ends!
  const matter3 = store.createBackgroundTask({
    requestId: "req-acmd-dedup-3",
    title: "未查看快命令仍正常唤醒",
    text: "跑快命令",
    channelId,
    assigneeAgentId: devAgent.id,
    ownerAgentId: devAgent.id,
    taskKind: "matter",
  });
  const runId3 = "run-dedup-3";
  engine.backgroundRuns.set(runId3, {
    id: runId3,
    assistantId: "asst-3",
    channelId,
    agentId: devAgent.id,
    phase: "answer",
    startedAt: Date.now(),
    stopRequested: false,
    backgroundTaskId: matter3.id,
    rootTaskId: matter3.id,
  });
  const issued3 = await engine.mcp.issueToken({
    runId: runId3,
    channelId,
    agentId: devAgent.id,
    taskId: matter3.id,
    rootTaskId: matter3.id,
    role: "member",
    agent: devAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const started3 = parseMcpToolResult(await mcpRpc(issued3.url, issued3.token, "tools/call", {
    name: "async_command_start",
    arguments: { command: fastCmd, label: "快速校验" },
  }));
  const jobId3 = started3.job.jobId;
  // Completion is visible before the log stream flushes and delivers the wakeup.
  await waitUntil(() => engine.deferredMatterAsyncWakeups.get(runId3)?.some(
    (entry) => entry.kind === "async_command" && entry.job.jobId === jobId3,
  ), 4_000);
  assert.equal(store.listFollowupsForMatter(matter3.id, false).length, 0);

  // Originating run ends WITHOUT calling async_command_status -> deferred wakeup flushes and enqueues cleanly!
  engine.backgroundRuns.delete(runId3);
  const flushed3 = engine.flushDeferredMatterAsyncWakeups(runId3, { deferTick: true });
  assert.equal(flushed3, true);
  const followups3 = store.listFollowupsForMatter(matter3.id, false);
  assert.equal(followups3.length, 1);
  assert.ok(followups3[0].text.includes(jobId3));
  assert.match(followups3[0].text, /自包含的最终交付结论/);
});
