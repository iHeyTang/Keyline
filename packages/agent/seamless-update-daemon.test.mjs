import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { basename, join } from "node:path";
import test from "node:test";
import { AsyncCommandManager } from "./async-command-manager.ts";
import { AgentDaemonServer } from "./daemon-server.ts";
import { AgentEngine } from "./engine.ts";
import { DEFAULT_SECRETARY_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { seedTestTeam } from "./test-team-fixture.mjs";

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

function daemonSocketPath(dir) {
  return process.platform === "win32" ? `\\\\.\\pipe\\${basename(dir)}` : join(dir, "d.sock");
}

function connectDaemonClient(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const messages = [];
    const waiters = [];
    let buf = "";

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const parsed = JSON.parse(line);
          if (waiters.length > 0) {
            waiters.shift()(parsed);
          } else {
            messages.push(parsed);
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    socket.once("error", reject);
    socket.once("connect", () => {
      resolve({
        socket,
        send(obj) {
          socket.write(JSON.stringify(obj) + "\n");
        },
        nextMessage(timeoutMs = 3_000) {
          if (messages.length > 0) return Promise.resolve(messages.shift());
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("UDS read timeout")), timeoutMs);
            waiters.push((msg) => {
              clearTimeout(timer);
              res(msg);
            });
          });
        },
        close() {
          socket.destroy();
        },
      });
    });
  });
}

test("AgentDaemonServer authenticates via Bearer token, hot-swaps UI hosts, queues retryable hostCalls across reconnect, and shuts down cleanly", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-daemon-uds-");
  const socketPath = daemonSocketPath(dir);
  let reattachCount = 0;

  const daemon = new AgentDaemonServer({
    dataDir: dir,
    socketPath,
    runtimeHash: "hash-abc-123",
    version: "0.4.0",
    hostReconnectGraceMs: 4_000,
    handleRpc: (method, args) => ({ echoedMethod: method, args }),
    onHostConnected: ({ reattached }) => {
      if (reattached) reattachCount += 1;
    },
  });
  onCleanup(() => daemon.shutdown());

  const manifest = await daemon.start();
  assert.equal(manifest.runtimeHash, "hash-abc-123");
  assert.ok(existsSync(join(dir, "agent-daemon.json")));

  // 1. Unauthorized client is rejected immediately.
  const badClient = await connectDaemonClient(socketPath);
  onCleanup(() => badClient.close());
  badClient.send({ type: "hello", token: "wrong-token", clientRole: "host" });
  const badReply = await badClient.nextMessage();
  assert.equal(badReply.type, "error");
  badClient.close();

  // 2. First authorized host connects and runs RPC.
  const host1 = await connectDaemonClient(socketPath);
  onCleanup(() => host1.close());
  host1.send({ type: "hello", token: manifest.token, clientRole: "host" });
  const welcome1 = await host1.nextMessage();
  assert.equal(welcome1.type, "welcome");
  assert.equal(welcome1.reattached, false);
  assert.equal(welcome1.runtimeHash, "hash-abc-123");

  host1.send({ id: 1, method: "echo_test", args: { hello: "world" } });
  const rpc1 = await host1.nextMessage();
  assert.equal(rpc1.id, 1);
  assert.equal(rpc1.ok, true);
  assert.deepEqual(rpc1.result, { echoedMethod: "echo_test", args: { hello: "world" } });

  // 3. Simulate UI-only hot-swap: host1 disconnects, daemon initiates a retryable Keychain hostCall
  //    AND a non-retryable browser hostCall during the brief gap.
  host1.close();
  await waitUntil(() => !daemon.getInfo().hostConnected);

  const queuedSecretPromise = daemon.callHost("connector.secret_get", { key: "feishu_secret" });
  await assert.rejects(
    () => daemon.callHost("browser_tab_eval", { tabId: "t1", script: "1+1" }),
    /界面外壳暂时未连接/,
  );

  // 4. New UI host2 connects and immediately receives the queued hostCall and replies!
  const host2 = await connectDaemonClient(socketPath);
  onCleanup(() => host2.close());
  host2.send({ type: "hello", token: manifest.token, clientRole: "host" });
  const welcome2 = await host2.nextMessage();
  assert.equal(welcome2.type, "welcome");
  assert.equal(welcome2.reattached, true);
  assert.equal(reattachCount, 1);

  const forwardedCall = await host2.nextMessage();
  assert.equal(forwardedCall.method, "connector.secret_get");
  assert.deepEqual(forwardedCall.args, { key: "feishu_secret" });
  host2.send({ hostReply: forwardedCall.hostCall, ok: true, result: { value: "super-secret" } });

  const resolvedSecret = await queuedSecretPromise;
  assert.deepEqual(resolvedSecret, { value: "super-secret" });

  // 5. Daemon shutdown cleans up socket & manifest files.
  await daemon.shutdown();
  assert.equal(existsSync(join(dir, "agent-daemon.json")), false);
  if (process.platform !== "win32") assert.equal(existsSync(socketPath), false);
  await assert.rejects(connectDaemonClient(socketPath));
});

test("a replacement host receives a fresh browser inventory call even when the old host never replied", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-daemon-uds-");
  const socketPath = daemonSocketPath(dir);
  const daemon = new AgentDaemonServer({
    dataDir: dir, socketPath, runtimeHash: "test", version: "test", handleRpc: () => null,
  });
  onCleanup(() => daemon.shutdown());
  const { token } = await daemon.start();
  const oldHost = await connectDaemonClient(socketPath);
  onCleanup(() => oldHost.close());
  oldHost.send({ type: "hello", token, clientRole: "host" });
  await oldHost.nextMessage();

  const cancelled = assert.rejects(daemon.callHost("browser_tab_list", {}), /已断开连接/);
  assert.equal((await oldHost.nextMessage()).method, "browser_tab_list");
  const newHost = await connectDaemonClient(socketPath);
  onCleanup(() => newHost.close());
  newHost.send({ type: "hello", token, clientRole: "host" });
  assert.equal((await newHost.nextMessage()).reattached, true);
  await Promise.race([
    cancelled,
    waitUntil(() => false, 500).then(() => {}),
  ]);

  const pending = daemon.callHost("browser_tab_list", {});
  const call = await newHost.nextMessage();
  newHost.send({ hostReply: call.hostCall, ok: true, result: [] });
  assert.deepEqual(await pending, []);
});

test("AsyncCommandManager preserves detached POSIX commands across restart and reattaches both running and already-finished jobs", async (t) => {
  if (process.platform === "win32") return;
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-acmd-reattach-");
  const logDir = join(dir, "logs");
  // Bound the wait even if the test fails while neither manager owns the children.
  const waitForSignal = (file) => `attempt=0
    while [ ! -f "${file}" ]; do
      attempt=$((attempt + 1))
      [ -d logs ] && [ "$attempt" -le 300 ] || exit 1
      sleep 0.05
    done`;

  const mgr1 = new AsyncCommandManager({ logDir });
  const unregisterMgr1Cleanup = onCleanup(() => mgr1.close());
  const runningJob = mgr1.start({
    command: `${waitForSignal("finish-live")}; echo SURVIVED_RESTART_OK`,
    label: "跨重启长命令",
    cwd: dir,
    runId: "run-survive",
    channelId: "channel:general",
    agentId: "agent:coder",
    wakeNote: "完成后继续验收",
  });
  const quickDuringRestart = mgr1.start({
    command: `${waitForSignal("finish-gap")}; echo FINISHED_DURING_GAP`,
    label: "重启间隙完成的命令",
    cwd: dir,
    runId: "run-gap",
    channelId: "channel:general",
    agentId: "agent:coder",
  });

  // Detach cleanly for planned restart (must NOT kill either child process!).
  const preserved = mgr1.prepareForRestart();
  assert.equal(preserved.length, 2);
  mgr1.close({ preserveRunning: true });
  unregisterMgr1Cleanup();

  // Release only the gap job and observe the wrapper's atomic exit marker.
  writeFileSync(join(dir, "finish-gap"), "");
  await waitUntil(() => existsSync(join(logDir, `${quickDuringRestart.jobId}.exit.json`)));
  assert.ok(runningJob.pid, "expected pid for POSIX async command");
  assert.doesNotThrow(() => process.kill(runningJob.pid, 0), "detached command must stay alive after prepareForRestart + close");

  // Boot a brand-new manager on the same logDir and reattach!
  const finished = [];
  const mgr2 = new AsyncCommandManager({
    logDir,
    onJobFinished: (snap) => finished.push(snap),
  });
  onCleanup(() => mgr2.close());

  const reattach = mgr2.reattachPersistedJobs();
  assert.equal(reattach.jobIds.length, 2);
  assert.equal(reattach.reattachedRunning, 1);
  assert.equal(reattach.finalizedOnReattach, 1);

  const gapSnap = finished.find((j) => j.jobId === quickDuringRestart.jobId);
  assert.ok(gapSnap, "command finished during restart gap should immediately fire onJobFinished");
  assert.equal(gapSnap.status, "completed");
  assert.equal(gapSnap.exitCode, 0);
  assert.ok(gapSnap.tailOutput.includes("FINISHED_DURING_GAP"));

  writeFileSync(join(dir, "finish-live"), "");
  const liveSnap = await waitUntil(() => finished.find((j) => j.jobId === runningJob.jobId), 5_000);
  assert.equal(liveSnap.status, "completed");
  assert.equal(liveSnap.exitCode, 0);
  assert.equal(liveSnap.reattached, true);
  assert.ok(liveSnap.tailOutput.includes("SURVIVED_RESTART_OK"));
});

test("Planned restart checkpoint suppresses abnormal-exit crash modal and silently auto-resumes paused matters and direct chats on boot", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-planned-resume-");
  const store1 = new AgentStore(dir, { abnormalExitReason: "none", launchSessionId: "sess-1" });
  const unregisterStore1Cleanup = onCleanup(() => store1.close());
  seedTestTeam(store1.workspace);

  const cliScript = join(dir, "mock-resume-cli.mjs");
  writeFileSync(
    cliScript,
    // Read the complete prompt before exiting so a delayed writer cannot hit EPIPE.
    `import { text } from "node:stream/consumers";
    await text(process.stdin);
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "平滑重启后已自动续跑完成" } }) + "\\n");\n`,
    "utf8",
  );
  store1.workspace.upsertProvider({
    id: "rt:mock-resume-cli",
    name: "Mock Resume CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: {
      argsTemplate: [cliScript],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
    available: true,
    enabled: true,
  });
  for (const agent of store1.workspace.listAgents(false)) {
    store1.workspace.upsertAgent({ ...agent, runtimeProviderId: "rt:mock-resume-cli" });
  }

  // Create an active matter and active direct chat run.
  const matter = store1.createBackgroundTask({
    requestId: "req-planned-matter",
    title: "平滑更新期间持续推进的任务",
    text: "完成发布前巡检",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  store1.begin({
    requestId: "run-planned-matter",
    text: "完成发布前巡检",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "完成发布前巡检", matter.id);

  store1.begin({
    requestId: "run-planned-chat",
    text: "总结接口变更",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "总结接口变更");

  const engine1 = new AgentEngine(store1, async () => ({ ok: true }), () => {});
  const unregisterEngine1Cleanup = onCleanup(() => engine1.close());
  const prepared = engine1.handle("prepare_planned_restart", {
    reason: "update_restart",
    autoResume: true,
    preserveAsyncCommands: true,
    targetRevision: "abcdef123456",
  });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.interruptedCount, 2);
  engine1.close({ preserveAsyncCommands: true });
  unregisterEngine1Cleanup();
  store1.close();
  unregisterStore1Cleanup();

  // Even if next boot sees an `app_crash` session flag, the planned restart checkpoint takes precedence:
  // NO crash modal, and both items silently auto-resume!
  const store2 = new AgentStore(dir, {
    abnormalExitReason: "app_crash",
    launchSessionId: "sess-2",
    previousSessionId: "sess-1",
  });
  onCleanup(() => store2.close());
  assert.equal(store2.getPendingAbnormalExitRecovery(), null, "planned restart must NOT trigger abnormal-exit crash modal");

  const customEvents = [];
  const engine2 = new AgentEngine(
    store2,
    async () => ({ ok: true }),
    () => {},
    (event, payload) => customEvents.push({ event, payload }),
    { plannedResumeDelayMs: 20 },
  );
  onCleanup(() => engine2.close());

  const resumedEvent = await waitUntil(
    () => customEvents.find((e) => e.event === "agent-update-resumed"),
    5_000,
  );
  assert.equal(resumedEvent.payload.resumedCount, 2);
  assert.equal(resumedEvent.payload.failedCount, 0);
  assert.equal(store2.getPendingPlannedRestartCheckpoint(), null);

  // Wait for both auto-resumed mock CLI runs to finish cleanly before closing store2.
  await waitUntil(() => engine2.handle("runtime_work_status", {}).busy === false, 5_000);
  const xray = store2.getMatterXray(matter.id);
  assert.equal(xray.matter.task.status, "completed", xray.matter.task.error);
  const resumeMail = xray.timeline.find(
    (ev) => ev.kind === "mail" && ev.subKind === "status" && ev.metadata?.systemNotice === "planned_restart_resumed",
  );
  assert.ok(resumeMail, "auto-resumed root matter should emit a unified planned_restart_resumed system notice");
  assert.equal(resumeMail.title, "已更新至新版本，已自动续跑");
});

test("Planned restart interrupting a running subtask never triggers failure_report recovery and emits a unified resume notice before the resumed subtask", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-planned-subtask-");
  const store1 = new AgentStore(dir, { abnormalExitReason: "none", launchSessionId: "sess-1" });
  const unregisterStore1Cleanup = onCleanup(() => store1.close());
  seedTestTeam(store1.workspace);

  const cliScript = join(dir, "mock-subtask-resume-cli.mjs");
  writeFileSync(
    cliScript,
    // Read the complete prompt before exiting so a delayed writer cannot hit EPIPE.
    `import { text } from "node:stream/consumers";
    await text(process.stdin);
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "子步骤更新续跑完成" } }) + "\\n");\n`,
    "utf8",
  );
  store1.workspace.upsertProvider({
    id: "rt:mock-subtask-resume-cli",
    name: "Mock Subtask Resume CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: {
      argsTemplate: [cliScript],
      promptMode: "stdin",
      outputMode: "jsonl",
      mcpInjectMode: "env_only",
    },
    available: true,
    enabled: true,
  });
  for (const agent of store1.workspace.listAgents(false)) {
    store1.workspace.upsertAgent({ ...agent, runtimeProviderId: "rt:mock-subtask-resume-cli" });
  }

  const matter = store1.createBackgroundTask({
    requestId: "req-planned-sub-matter",
    title: "修复诊断测试",
    text: "推进子步骤修复",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    ownerAgentId: "agent:coder",
    taskKind: "matter",
  });
  const rootRun = store1.begin({
    requestId: "run-planned-sub-root",
    text: "推进子步骤修复",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "推进子步骤修复", matter.id);
  store1.finish(rootRun.id, "completed", "已拆分子步骤");

  const sub = store1.createBackgroundTask({
    requestId: "req-planned-sub-1",
    title: "修改：修复 Glow 正式构建拦截的 Aegis 诊断测试",
    text: "修复诊断测试",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    assigneeAgentId: "agent:coder",
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "subtask",
  });
  const subRun = store1.begin({
    requestId: "run-planned-sub-1",
    text: "修复诊断测试",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
  }, "修复诊断测试", sub.id);

  const engine1 = new AgentEngine(store1, async () => ({ ok: true }), () => {});
  const unregisterEngine1Cleanup = onCleanup(() => engine1.close());
  const prepared = engine1.handle("prepare_planned_restart", {
    reason: "update_restart",
    autoResume: true,
    preserveAsyncCommands: true,
    targetRevision: "deadbeef1234",
  });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.interruptedCount, 1);

  // Simulate the interrupted subtask's run unwinding BEFORE engine1.close() runs (orchestrator.closed is still false).
  store1.finish(subRun.id, "interrupted", "Keyline 正在平滑更新重启，即将自动续跑。已有进展已保留。");
  engine1.orchestrator.onTaskRunFinished(sub.id, "interrupted", "");

  const failureMailsBeforeRestart = store1.workspace.listMail({ rootTaskId: matter.id, limit: 50 })
    .filter((m) => m.kind === "failure_report");
  assert.equal(failureMailsBeforeRestart.length, 0, "interrupted subtask must NEVER emit failure_report");
  const recoveryTasksBeforeRestart = store1.background.listSubtasksForMatter(matter.id, true)
    .filter((task) => task.taskKind === "recovery");
  assert.equal(recoveryTasksBeforeRestart.length, 0, "interrupted subtask must NEVER spawn an owner recovery task");
  assert.equal(store1.background.task(matter.id).recoveryAttempts ?? 0, 0);

  engine1.close({ preserveAsyncCommands: true });
  unregisterEngine1Cleanup();
  store1.close();
  unregisterStore1Cleanup();

  // Boot next session: auto-resume retries the interrupted subtask and emits the unified system notice before it.
  const store2 = new AgentStore(dir, {
    abnormalExitReason: "none",
    launchSessionId: "sess-2",
    previousSessionId: "sess-1",
  });
  onCleanup(() => store2.close());
  const customEvents = [];
  const engine2 = new AgentEngine(
    store2,
    async () => ({ ok: true }),
    () => {},
    (event, payload) => customEvents.push({ event, payload }),
    { plannedResumeDelayMs: 20 },
  );
  onCleanup(() => engine2.close());

  await waitUntil(() => customEvents.find((e) => e.event === "agent-update-resumed"), 5_000);
  await waitUntil(() => engine2.handle("runtime_work_status", {}).busy === false, 5_000);

  const xray = store2.getMatterXray(matter.id);
  const failureNotices = xray.timeline.filter((ev) => ev.kind === "mail" && ev.subKind === "failure_report");
  assert.equal(failureNotices.length, 0);
  const resumeIdx = xray.timeline.findIndex(
    (ev) => ev.kind === "mail" && ev.subKind === "status" && ev.metadata?.systemNotice === "planned_restart_resumed",
  );
  const subIdx = xray.timeline.findIndex(
    (ev) => ev.kind === "subtask_event" && ev.taskId === sub.id,
  );
  assert.ok(resumeIdx >= 0, "expected planned_restart_resumed notice in subtask matter timeline");
  assert.ok(subIdx >= 0, "expected resumed subtask_event in timeline");
  assert.ok(
    xray.timeline[resumeIdx].at < xray.timeline[subIdx].at,
    `expected resume notice (${xray.timeline[resumeIdx].at}) to sort before resumed subtask (${xray.timeline[subIdx].at})`,
  );
  assert.equal(xray.timeline[resumeIdx].title, "已更新至新版本，已自动续跑");
});

test("Staged update registration, runtime_work_status, Drain mode pause, and automatic swap trigger work end-to-end", async (t) => {
  if (process.platform === "win32") return;
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-drain-update-");
  const stagedBundleDir = join(dir, ".Keyline Dev.staged.app");
  const targetBundleDir = join(dir, "Keyline Dev.app");
  mkdirSync(stagedBundleDir, { recursive: true });
  mkdirSync(targetBundleDir, { recursive: true });

  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);

  const hostCalls = [];
  const customEvents = [];
  const engine = new AgentEngine(
    store,
    async (method, args) => {
      hostCalls.push({ method, args });
      return { ok: true };
    },
    () => {},
    (event, payload) => customEvents.push({ event, payload }),
    { runtimeHash: "hash-current-v1", daemonMode: true },
  );
  onCleanup(() => engine.close());

  // Start a running async command so the engine is BUSY.
  const cmd = engine.asyncCommands.start({
    command: "sleep 0.5; echo DONE_DRAIN",
    label: "构建验证任务",
    cwd: dir,
    runId: "run-drain-1",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
    wakeOnComplete: false,
  });

  const work1 = engine.handle("runtime_work_status", {});
  assert.equal(work1.busy, true);
  assert.equal(work1.uiCoupledBusy, false);
  assert.equal(work1.runningAsyncCommands, 1);
  assert.equal(work1.runtimeHash, "hash-current-v1");

  // 1. Register a runtime-changed staged update (different hash -> uiOnly: false).
  const registered = engine.handle("staged_update_register", {
    stagedBundlePath: stagedBundleDir,
    targetBundlePath: targetBundleDir,
    bundleId: "dev.keyline.launcher.dev",
    version: "0.4.0",
    revision: "deadbeef1234",
    agentRuntimeHash: "hash-next-v2",
  });
  assert.equal(registered.stagedUpdate.uiOnly, false);
  assert.equal(registered.readyForDrainSwap, false);
  assert.equal(hostCalls.length, 0);

  // 2. Enable Drain mode while busy -> must NOT trigger swap yet!
  const draining = engine.handle("update_set_drain_mode", { enabled: true });
  assert.equal(draining.workStatus.drainMode, true);
  assert.equal(hostCalls.length, 0, "must not apply update while async command is still running");

  // 3. Once the running command finishes, Drain mode automatically invokes `app.apply_staged_update`!
  const applyCall = await waitUntil(
    () => hostCalls.find((c) => c.method === "app.apply_staged_update"),
    5_000,
  );
  assert.equal(applyCall.args.mode, "full");
  assert.equal(applyCall.args.preserveDaemon, false);
  assert.equal(applyCall.args.reason, "drain_swap");
  assert.equal(engine.asyncCommands.getStatus(cmd.jobId)?.status, "completed");

  // 4. Register a UI-only staged update (same hash -> uiOnly: true) while busy with an async command,
  //    and verify `update_apply_now` preserves the daemon (`preserveDaemon: true`)!
  engine.handle("staged_update_dismiss", {});
  const cmd2 = engine.asyncCommands.start({
    command: "sleep 3",
    label: "持续后台命令",
    cwd: dir,
    runId: "run-ui-only",
    channelId: DEFAULT_SECRETARY_CHANNEL_ID,
    agentId: "agent:coder",
    wakeOnComplete: false,
  });
  onCleanup(() => engine.asyncCommands.cancel(cmd2.jobId, { suppressWakeup: true }));

  const uiOnlyState = engine.handle("staged_update_register", {
    stagedBundlePath: stagedBundleDir,
    targetBundlePath: targetBundleDir,
    bundleId: "dev.keyline.launcher.dev",
    version: "0.4.0",
    revision: "cafe1234",
    agentRuntimeHash: "hash-current-v1",
  });
  assert.equal(uiOnlyState.stagedUpdate.uiOnly, true);
  assert.equal(uiOnlyState.readyForDrainSwap, true, "UI-only update is immediately ready when no browser tab is active");

  hostCalls.length = 0;
  const appliedUiOnly = await engine.handle("update_apply_now", { mode: "auto" });
  assert.equal(appliedUiOnly.mode, "ui_only");
  assert.equal(hostCalls[0]?.method, "app.apply_staged_update");
  assert.equal(hostCalls[0]?.args.preserveDaemon, true);
  assert.equal(engine.asyncCommands.getStatus(cmd2.jobId)?.status, "running", "UI-only swap must keep async commands running");
});

test("a direct host update must never also launch a previous staged update while exiting", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-seamless-");
  const stagedBundlePath = join(dir, ".Keyline Dev.staged.app");
  const targetBundlePath = join(dir, "Keyline Dev.app");
  mkdirSync(stagedBundlePath);
  mkdirSync(targetBundlePath);
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const calls = [];
  const engine = new AgentEngine(store, async method => {
    calls.push(method);
    return { ok: true };
  }, () => {}, () => {}, { runtimeHash: "current", daemonMode: true });
  onCleanup(() => engine.close());
  engine.handle("staged_update_register", {
    stagedBundlePath, targetBundlePath, bundleId: "dev.keyline.launcher.dev",
    version: "0.4.0", revision: "old-staged", agentRuntimeHash: "old",
  });
  await engine.handle("host_prepare_exit", { mode: "full_update_idle" });
  // Both the background timer and a run finishing may publish during shutdown.
  engine.tickBackground();
  engine.tickBackground();
  assert.deepEqual(calls.filter(method => method.startsWith("app.")), ["app.request_exit"]);
});

test("a rejected swap allows later work and a single retry", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-seamless-");
  const stagedBundlePath = join(dir, ".Keyline Dev.staged.app");
  const targetBundlePath = join(dir, "Keyline Dev.app");
  mkdirSync(stagedBundlePath);
  mkdirSync(targetBundlePath);
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const calls = [];
  const engine = new AgentEngine(store, async method => {
    calls.push(method);
    if (calls.length === 1) throw new Error("busy");
    return { ok: true };
  }, () => {}, () => {}, { runtimeHash: "current", daemonMode: true });
  onCleanup(() => engine.close());
  engine.handle("staged_update_register", {
    stagedBundlePath, targetBundlePath, bundleId: "dev.keyline.launcher.dev",
    version: "0.4.0", revision: "old-staged", agentRuntimeHash: "old",
  });
  await assert.rejects(engine.handle("update_apply_now", {}), /busy/);
  assert.equal(engine.getRuntimeWorkStatus().drainMode, false);
  engine.setDrainMode(true);
  await assert.rejects(engine.handle("update_apply_now", {}), /正在更新/);
  assert.deepEqual(calls, ["app.apply_staged_update", "app.apply_staged_update"]);
});
