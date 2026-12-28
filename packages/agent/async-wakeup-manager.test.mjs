import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AsyncWakeupManager,
  AsyncWakeupStore,
  buildActiveWakeupWatchesContextNote,
  buildWakeupWatchPrompt,
  buildWakeupWatchTriggerLabel,
} from "./async-wakeup-manager.ts";
import { buildAutonomyProtocolLines } from "./autonomy-protocol.ts";
import { AgentEngine } from "./engine.ts";
import { LocalCliServer } from "./local-cli-server.ts";
import { classifyKeylineNativeMcpPermission } from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";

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

test("command_poll regex_not_match detects approval & rejection, and treats non-zero exit as probe error instead of false match", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-aw-cmd-"));
  const db = new DatabaseSync(join(dir, "test.sqlite"));
  let manager;
  t.after(() => {
    manager?.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const store = new AsyncWakeupStore(db);
  store.initialize();

  const statusFile = join(dir, "ops-status.txt");
  writeFileSync(statusFile, "BU1: 申请中\nBU5: 申请中\n", "utf8");

  const wakeups = [];
  manager = new AsyncWakeupManager({ store, onWakeup: (ev) => wakeups.push(ev) });

  const watch = manager.create({
    kind: "command_poll",
    label: "轮询双站 OPS 审批单状态",
    wakePrompt: "核查两张 OPS 工单最终状态：通过则部署，驳回则汇报。",
    channelId: "channel:general",
    agentId: "agent:ops",
    rootTaskId: "matter-1",
    intervalSec: 30,
    maxConsecutiveErrors: 3,
    defaultCwd: dir,
    config: {
      command: process.platform === "win32" ? "type ops-status.txt" : "cat ops-status.txt",
      matchMode: "regex_not_match",
      matchPattern: "申请中|待审批",
    },
  });

  // 1. Still pending -> 0-token skip, no wakeup
  const r1 = await manager.checkNow(watch.watchId);
  assert.equal(r1.matched, false);
  assert.equal(wakeups.length, 0);
  assert.equal(r1.watch.checkCount, 1);

  // 2. Transient probe failure (missing file -> exit 1) MUST NOT falsely satisfy regex_not_match!
  rmSync(statusFile);
  const r2 = await manager.checkNow(watch.watchId);
  assert.equal(r2.matched, false);
  assert.ok(r2.error);
  assert.equal(r2.watch.consecutiveErrors, 1);
  assert.equal(wakeups.length, 0);

  // 3. Status transitions to approved -> immediately wakes!
  writeFileSync(statusFile, "BU1: 已通过\nBU5: 已通过\n", "utf8");
  const r3 = await manager.checkNow(watch.watchId);
  assert.equal(r3.matched, true);
  assert.equal(wakeups.length, 1);
  assert.equal(wakeups[0].triggerReason, "matched");
  assert.equal(wakeups[0].watch.status, "triggered");
  assert.ok(wakeups[0].evidence.includes("已通过"));

  const label = buildWakeupWatchTriggerLabel(wakeups[0]);
  assert.match(label, /命令轮询命中.*轮询双站 OPS 审批单状态/);
  const prompt = buildWakeupWatchPrompt(wakeups[0]);
  assert.ok(prompt.includes("核查两张 OPS 工单最终状态"));
  assert.ok(prompt.includes("BU1: 已通过"));
});

test("http_poll supports json_equals and output_change with baseline seeding", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-aw-http-"));
  const db = new DatabaseSync(join(dir, "test.sqlite"));
  let manager;
  t.after(() => {
    manager?.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const store = new AsyncWakeupStore(db);
  store.initialize();

  let statusVal = "pending";
  const wakeups = [];
  manager = new AsyncWakeupManager({
    store,
    onWakeup: (ev) => wakeups.push(ev),
    fetcher: async () => ({
      ok: true,
      status: 200,
      text: JSON.stringify({ data: { approval: { status: statusVal } } }),
    }),
  });

  const watch = manager.create({
    kind: "http_poll",
    label: "监听审批接口状态",
    wakePrompt: "继续发布流程",
    channelId: "channel:general",
    agentId: "agent:ops",
    intervalSec: 30,
    config: {
      url: "https://ops.example.internal/api/status",
      extractMode: "json",
      selector: "data.approval.status",
      matchMode: "json_equals",
      matchPattern: "approved",
    },
  });

  const c1 = await manager.checkNow(watch.watchId);
  assert.equal(c1.matched, false);
  assert.equal(wakeups.length, 0);

  statusVal = "approved";
  const c2 = await manager.checkNow(watch.watchId);
  assert.equal(c2.matched, true);
  assert.equal(wakeups.length, 1);
  assert.equal(wakeups[0].watch.status, "triggered");
});

test("connector_event real-time subscription matches group message and cancels same-group command_poll sibling", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-aw-conn-"));
  const db = new DatabaseSync(join(dir, "test.sqlite"));
  let manager;
  t.after(() => {
    manager?.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const store = new AsyncWakeupStore(db);
  store.initialize();

  const wakeups = [];
  manager = new AsyncWakeupManager({ store, onWakeup: (ev) => wakeups.push(ev) });

  const pollWatch = manager.create({
    kind: "command_poll",
    label: "定时查 OPS 工单",
    wakePrompt: "核查审批结果并发布",
    groupId: "ops-v353-approval",
    channelId: "channel:general",
    agentId: "agent:ops",
    rootTaskId: "matter-ops",
    intervalSec: 120,
    defaultCwd: dir,
    config: { command: "echo pending", matchMode: "regex_not_match", matchPattern: "pending" },
  });

  const eventWatch = manager.create({
    kind: "connector_event",
    label: "监听飞书发布群审批回复",
    wakePrompt: "核查审批结果并发布",
    groupId: "ops-v353-approval",
    channelId: "channel:general",
    agentId: "agent:ops",
    rootTaskId: "matter-ops",
    config: {
      platform: "feishu",
      chatTitleContains: "发布群",
      senderMatch: "加菲|颜俊贤",
      textPattern: "已批|通过|ok|同意",
    },
  });

  // 1. Local managed bot echo should be ignored
  assert.equal(manager.handleConnectorEvent({
    externalEventId: "evt-bot-1",
    platform: "feishu",
    endpointId: "ep-1",
    externalChatId: "oc_release",
    chatTitle: "生产发布群",
    senderName: "加菲",
    isLocalManagedBot: true,
    text: "已批",
    timestamp: Date.now(),
  }), 0);

  // 2. Unrelated chatter in same group should not wake
  assert.equal(manager.handleConnectorEvent({
    externalEventId: "evt-noise-1",
    platform: "feishu",
    endpointId: "ep-1",
    externalChatId: "oc_release",
    chatTitle: "生产发布群",
    senderName: "加菲（颜俊贤）",
    isLocalManagedBot: false,
    text: "稍等我看一眼",
    timestamp: Date.now(),
  }), 0);

  // 3. Matching reply wakes immediately AND atomically cancels the sibling command_poll!
  const matched = manager.handleConnectorEvent({
    externalEventId: "evt-ok-1",
    platform: "feishu",
    endpointId: "ep-1",
    externalChatId: "oc_release",
    chatTitle: "生产发布群",
    senderName: "加菲（颜俊贤）",
    isLocalManagedBot: false,
    text: "两张单都已批，可以发了",
    timestamp: Date.now(),
  });
  assert.equal(matched, 1);
  assert.equal(wakeups.length, 1);
  assert.equal(wakeups[0].watch.watchId, eventWatch.watchId);
  assert.ok(wakeups[0].evidence.includes("两张单都已批"));

  // Sibling pollWatch must now be cancelled
  const siblingAfter = manager.getSummary(pollWatch.watchId);
  assert.equal(siblingAfter?.status, "cancelled");
  assert.equal(manager.listActiveForMatter("matter-ops").length, 0);
});

test("file_event, webhook_signal (HTTP /wake/<token>), timer, matter_event, timeout, and SQLite restart durability", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-aw-multi-"));
  const dbPath = join(dir, "durable.sqlite");
  let db = new DatabaseSync(dbPath);
  let manager;
  let cliServer;
  t.after(async () => {
    manager?.stop();
    try {
      await cliServer?.stop();
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
  const store1 = new AsyncWakeupStore(db);
  store1.initialize();

  const wakeups = [];
  const silentExpired = [];
  const readyMatters = new Set();

  const manager1 = new AsyncWakeupManager({
    store: store1,
    onWakeup: (ev) => wakeups.push(ev),
    onSilentExpire: (w) => silentExpired.push(w),
    isMatterReady: (id) => ({ ready: readyMatters.has(id), title: `Task ${id}`, summary: "done" }),
    getSignalBaseUrl: () => {
      const info = cliServer?.getInfo();
      return info?.running ? `http://127.0.0.1:${info.port}` : undefined;
    },
  });
  manager = manager1;

  cliServer = new LocalCliServer({
    dataDir: dir,
    handleRpc: () => ({ ok: true }),
    onWakeSignal: (token, payload, meta) => manager1.handleWebhookSignal(token, payload, meta),
  });
  await cliServer.start();

  // 1. webhook_signal via live loopback HTTP POST /wake/<token>
  const sigWatch = manager1.create({
    kind: "webhook_signal",
    label: "等待 CI 回调",
    wakePrompt: "处理 CI 回调结果",
    channelId: "channel:general",
    agentId: "agent:dev",
    config: {},
  });
  assert.ok(sigWatch.signalUrl?.startsWith("http://127.0.0.1:"));

  // Bad token -> 404
  const badRes = await fetch(`${sigWatch.signalUrl}bad`, { method: "POST", body: "{}" });
  assert.equal(badRes.status, 404);
  await badRes.text();

  // Valid token -> 200 & wakes immediately
  const okRes = await fetch(sigWatch.signalUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deploy: "green", buildId: 42 }),
  });
  assert.equal(okRes.status, 200);
  await okRes.text();
  assert.equal(wakeups.length, 1);
  assert.ok(wakeups[0].evidence.includes('"buildId": 42'));

  // 2. file_event (exists)
  const targetFile = join(dir, "release-ready.flag");
  const fileWatch = manager1.create({
    kind: "file_event",
    label: "等待产物标记文件",
    wakePrompt: "开始上传产物",
    channelId: "channel:general",
    agentId: "agent:dev",
    config: { targetPath: targetFile, fileEventMode: "exists" },
  });
  assert.equal((await manager1.checkNow(fileWatch.watchId)).matched, false);
  writeFileSync(targetFile, "ok", "utf8");
  assert.equal((await manager1.checkNow(fileWatch.watchId)).matched, true);
  assert.equal(wakeups.length, 2);

  // 3. matter_event
  const matterWatch = manager1.create({
    kind: "matter_event",
    label: "等待构建任务完成",
    wakePrompt: "构建完成后开始发布",
    channelId: "channel:general",
    agentId: "agent:ops",
    config: { waitForMatterIds: ["m-a", "m-b"], waitMode: "all" },
  });
  readyMatters.add("m-a");
  assert.equal(manager1.handleMatterCompleted("m-a"), 0);
  readyMatters.add("m-b");
  assert.equal(manager1.handleMatterCompleted("m-b"), 1);
  assert.equal(wakeups.length, 3);
  assert.equal(manager1.getSummary(matterWatch.watchId)?.status, "triggered");

  // 4. Create timer + expiring watch, close DB, reopen fresh AsyncWakeupManager -> survives restart!
  const now = Date.now();
  const timerWatch = manager1.create({
    kind: "timer",
    label: "30 分钟后复检",
    wakePrompt: "再次检查浏览器审批状态",
    channelId: "channel:general",
    agentId: "agent:ops",
    maxTriggers: 2,
    intervalSec: 60,
    config: { wakeAt: now + 60_000 },
  }, now);
  const timeoutWatch = manager1.create({
    kind: "webhook_signal",
    label: "静默超时测试",
    wakePrompt: "不会触发",
    channelId: "channel:general",
    agentId: "agent:ops",
    maxDurationSec: 120,
    onTimeout: "expire",
    config: {},
  }, now);

  manager1.stop();
  manager = undefined;
  db.close();
  db = undefined;

  db = new DatabaseSync(dbPath);
  const store2 = new AsyncWakeupStore(db);
  store2.initialize();
  const wakeupsAfterRestart = [];
  const manager2 = new AsyncWakeupManager({
    store: store2,
    onWakeup: (ev) => wakeupsAfterRestart.push(ev),
    onSilentExpire: (w) => silentExpired.push(w),
  });
  manager = manager2;

  assert.equal(manager2.listActiveSummaries().length, 2);

  // Fire timer #1
  await manager2.tickDue(now + 61_000);
  assert.equal(wakeupsAfterRestart.length, 1);
  assert.equal(wakeupsAfterRestart[0].watch.watchId, timerWatch.watchId);
  assert.equal(wakeupsAfterRestart[0].watch.status, "active", "maxTriggers=2 should remain active after 1st fire");

  // Fire timer #2 + expire timeoutWatch
  await manager2.tickDue(now + 130_000);
  assert.equal(wakeupsAfterRestart.length, 2);
  assert.equal(manager2.getSummary(timerWatch.watchId)?.status, "triggered");
  assert.equal(manager2.getSummary(timeoutWatch.watchId)?.status, "expired");
  assert.equal(silentExpired.length, 1);
});

test("AgentEngine + MCP integration: wakeup_watch tools, Matter status retention, readonly guard, and wakeup followup", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-aw-engine-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ ok: true }), () => {});
  const mcp = engine["mcp"];
  t.after(async () => {
    try {
      await mcp.close();
    } finally {
      engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
  const secretary = store.workspace.getSecretaryAgent();
  const orgId = store.workspace.getActiveOrganizationId();

  // Create a Matter
  const matter = store.createBackgroundTask({
    requestId: "req-ops-release",
    orgId,
    title: "v3.5.3 双站正式发布",
    text: "检查审批并发布",
    channelId: "channel:general",
    ownerAgentId: secretary.id,
    assigneeAgentId: secretary.id,
    taskKind: "matter",
  });
  store.updateMatterMeta(matter.id, { matterPhase: "running", disposition: "in_progress" });

  // Issue MCP grant for this Matter turn
  const issued = await mcp.issueToken({
    runId: "run-ops-1",
    channelId: "channel:general",
    agentId: secretary.id,
    taskId: matter.id,
    rootTaskId: matter.id,
    role: "member",
    agent: secretary,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const mcpUrl = issued.url;
  const token = issued.token;

  // 1. tools/list exposes all 3 wakeup_watch tools at Layer 1
  const listed = await mcpRpc(mcpUrl, token, "tools/list", {});
  const names = new Set((listed.result?.tools ?? []).map((tool) => tool.name));
  assert.ok(names.has("wakeup_watch_create"));
  assert.ok(names.has("wakeup_watch_list"));
  assert.ok(names.has("wakeup_watch_cancel"));

  // 2. Create a command_poll watch via MCP (read-only probe -> zero approval popup!)
  const created = parseMcpToolResult(await mcpRpc(mcpUrl, token, "tools/call", {
    name: "wakeup_watch_create",
    arguments: {
      kind: "command_poll",
      label: "轮询 OPS 审批单",
      wakePrompt: "双站审批通过后执行并行部署",
      command: "echo pending",
      matchMode: "regex_not_match",
      matchPattern: "pending",
      intervalSec: 60,
    },
  }));
  assert.equal(created.ok, true);
  assert.ok(created.watch.watchId.startsWith("aw_"));

  // 3. When the root turn finishes, Matter stays in_progress ("等待唤醒中") instead of finalizing to needs_review!
  store.background.updateMatterMeta(matter.id, { status: "completed", finishedAt: Date.now() }, Date.now());
  engine["orchestrator"].onTaskRunFinished(matter.id, "completed", "已提醒加菲并挂起审批监听。");
  store.reconcileIdleMatter(matter.id);
  const xrayDuringWait = engine.handle("matter_xray", { taskId: matter.id });
  assert.equal(xrayDuringWait.matter.interactionState, "in_progress");
  assert.equal(xrayDuringWait.matter.activeWakeupWatches?.length, 1);
  assert.equal(xrayDuringWait.matter.hasActiveTaskWork, false);
  assert.equal(xrayDuringWait.activeWakeupWatches?.length, 1);
  assert.match(xrayDuringWait.matter.bossSummary, /等待唤醒中/);

  // Context note summarizes active watches cleanly
  const note = buildActiveWakeupWatchesContextNote(xrayDuringWait.matter.activeWakeupWatches);
  assert.ok(note?.includes("轮询 OPS 审批单"));

  // 4. Triggering watch via RPC wakes the Matter with a serialized followup & triggerKind="async_wakeup_triggered"
  engine.handle("wakeup_watch_trigger_now", { watchId: created.watch.watchId, note: "审批已通过" });
  const followups = store.listFollowupsForMatter(matter.id);
  assert.equal(followups.length, 1);
  assert.ok(followups[0].text.includes("双站审批通过后执行并行部署"));
  const mails = store.workspace.listMail({ rootTaskId: matter.id, limit: 20 });
  const wakeMail = mails.find((m) => m.metadata?.triggerKind === "async_wakeup_triggered");
  assert.ok(wakeMail, "expected boss_instruction mail tagged with async_wakeup_triggered");

  // 5. Cancelling a watch via RPC reconciles idle Matter back to needs_action
  const w2 = parseMcpToolResult(await mcpRpc(mcpUrl, token, "tools/call", {
    name: "wakeup_watch_create",
    arguments: {
      kind: "timer",
      label: "一小时后复查",
      wakePrompt: "复查状态",
      delaySec: 3600,
    },
  }));
  assert.equal(w2.ok, true);
  store.background.updateMatterMeta(followups[0].id, { status: "running" }, Date.now());
  const bundle = engine.handle("channel_workspace_bundle", { orgId });
  const duringFollowup = bundle.matters.find((item) => item.task.id === matter.id);
  assert.equal(duringFollowup?.task.status, "completed");
  assert.equal(duringFollowup?.hasActiveTaskWork, true);
  assert.ok(duringFollowup?.activeWakeupWatches?.some((watch) => watch.watchId === w2.watch.watchId));

  // Finish followup so only w2 holds Matter open
  store.background.updateMatterMeta(followups[0].id, { status: "completed", finishedAt: Date.now() }, Date.now());
  engine["orchestrator"].onTaskRunFinished(followups[0].id, "completed", "继续等待");
  const beforeCancel = store.getMatterXray(matter.id).matter;
  assert.equal(beforeCancel.interactionState, "in_progress");
  assert.equal(beforeCancel.hasActiveTaskWork, false);

  const cancelRes = engine.handle("wakeup_watch_cancel", { watchId: w2.watch.watchId });
  assert.equal(cancelRes.cancelled, true);
  const afterCancel = store.getMatterXray(matter.id).matter;
  assert.equal(afterCancel.interactionState, "needs_review");
  assert.match(afterCancel.bossSummary, /已取消异步监听/);

  // 6. Readonly partner can create connector_event watch, but is blocked from command_poll
  const readonlyAgent = { ...secretary, executionSafetyMode: "readonly" };
  const roIssued = await mcp.issueToken({
    runId: "run-ro-1",
    channelId: "channel:general",
    agentId: readonlyAgent.id,
    role: "member",
    agent: readonlyAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const roToken = roIssued.token;

  await assert.rejects(async () => {
    parseMcpToolResult(await mcpRpc(mcpUrl, roToken, "tools/call", {
      name: "wakeup_watch_create",
      arguments: {
        kind: "command_poll",
        label: "只读禁止命令",
        wakePrompt: "继续",
        command: "echo ok",
      },
    }));
  }, /readonly/);

  const roEvent = parseMcpToolResult(await mcpRpc(mcpUrl, roToken, "tools/call", {
    name: "wakeup_watch_create",
    arguments: {
      kind: "connector_event",
      label: "只读允许外部订阅",
      wakePrompt: "继续",
      platform: "feishu",
      chatTitleContains: "发布群",
    },
  }));
  assert.equal(roEvent.ok, true);

  // 7. Runtime permission fast-path & autonomy prompt guidance
  assert.equal(classifyKeylineNativeMcpPermission("wakeup_watch_list", "readonly")?.decision, "allow");
  assert.equal(classifyKeylineNativeMcpPermission("wakeup_watch_create", "readonly")?.decision, "allow");
  assert.equal(classifyKeylineNativeMcpPermission("wakeup_watch_cancel", "workspace_write")?.decision, "allow");

  const promptLines = buildAutonomyProtocolLines({ mode: "matter_owner" });
  assert.ok(promptLines.some((l) => l.includes("wakeup_watch_create")));
});

test("defers Matter wakeup_watch triggers while same-partner run is active and discards on manual stop", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-wakeup-defer-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ ok: true }), () => {});
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  engine.tickBackground = () => {};
  const secretary = store.workspace.getSecretaryAgent();
  const orgId = store.workspace.getActiveOrganizationId();
  const matter = store.createBackgroundTask({
    requestId: "wakeup-defer-matter-1",
    orgId,
    title: "运行中监听延迟入队验证",
    text: "测试监听触发与活跃 run 并发时的去重延迟",
    channelId: "channel:general",
    ownerAgentId: secretary.id,
    assigneeAgentId: secretary.id,
    taskKind: "matter",
  });

  const runId1 = "run-wakeup-active-1";
  engine.backgroundRuns.set(runId1, {
    id: runId1,
    assistantId: "asst-w1",
    channelId: "channel:general",
    agentId: secretary.id,
    phase: "tool",
    startedAt: Date.now(),
    stopRequested: false,
    backgroundTaskId: matter.id,
    rootTaskId: matter.id,
  });

  const w1 = engine.asyncWakeups.create({
    kind: "timer",
    label: "运行中命中测试",
    wakePrompt: "复查结果",
    config: { delaySec: 3600 },
    channelId: "channel:general",
    agentId: secretary.id,
    taskId: matter.id,
    rootTaskId: matter.id,
  });

  // Trigger while run is active -> must defer instead of enqueueing mid-run
  engine.handle("wakeup_watch_trigger_now", { watchId: w1.watchId, note: "运行中提前命中" });
  assert.equal(store.listFollowupsForMatter(matter.id, false).length, 0);

  // If the run is manually stopped, deferred watch wakeups are discarded cleanly
  engine.backgroundRuns.delete(runId1);
  assert.equal(engine.flushDeferredMatterAsyncWakeups(runId1, { discard: true }), false);
  assert.equal(store.listFollowupsForMatter(matter.id, false).length, 0);

  // When a run finishes normally, a deferred watch trigger flushes cleanly into a single followup
  const runId2 = "run-wakeup-active-2";
  engine.backgroundRuns.set(runId2, {
    id: runId2,
    assistantId: "asst-w2",
    channelId: "channel:general",
    agentId: secretary.id,
    phase: "tool",
    startedAt: Date.now(),
    stopRequested: false,
    backgroundTaskId: matter.id,
    rootTaskId: matter.id,
  });
  const w2 = engine.asyncWakeups.create({
    kind: "timer",
    label: "正常结束续跑测试",
    wakePrompt: "继续推进下一阶段",
    config: { delaySec: 3600 },
    channelId: "channel:general",
    agentId: secretary.id,
    taskId: matter.id,
    rootTaskId: matter.id,
  });
  engine.handle("wakeup_watch_trigger_now", { watchId: w2.watchId, note: "正常命中" });
  assert.equal(store.listFollowupsForMatter(matter.id, false).length, 0);

  engine.backgroundRuns.delete(runId2);
  assert.equal(engine.flushDeferredMatterAsyncWakeups(runId2, { deferTick: true }), true);
  const followups = store.listFollowupsForMatter(matter.id, false);
  assert.equal(followups.length, 1);
  assert.ok(followups[0].text.includes("继续推进下一阶段"));
});
