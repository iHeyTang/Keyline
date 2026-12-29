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

  // 3. Matching reply wakes immediately AND atomically cancels the sibling command_poll trigger on the merged wait!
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
  assert.equal(pollWatch.watchId, eventWatch.watchId, "same active groupId merges into one unified wait");
  assert.equal(wakeups[0].watch.watchId, eventWatch.watchId);
  assert.equal(wakeups[0].matchedTrigger?.kind, "connector_event");
  assert.ok(wakeups[0].evidence.includes("两张单都已批"));

  // Wait is settled, matched connector trigger is triggered, and sibling command_poll trigger is cancelled
  const settled = manager.getSummary(pollWatch.watchId);
  assert.equal(settled?.status, "triggered");
  assert.equal(settled?.triggers?.length, 2);
  assert.equal(settled?.triggers?.find((tr) => tr.kind === "command_poll")?.status, "cancelled");
  assert.equal(settled?.triggers?.find((tr) => tr.kind === "connector_event")?.status, "triggered");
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

test("unified multi-trigger wait: progress trigger wakes without closing wait, primary settles and cancels siblings, unified TTL fires once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-aw-unified-"));
  const db = new DatabaseSync(join(dir, "test.sqlite"));
  let manager;
  t.after(() => {
    manager?.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const store = new AsyncWakeupStore(db);
  store.initialize();

  const statusFile = join(dir, "mr-status.txt");
  writeFileSync(statusFile, "opened\n", "utf8");

  const wakeups = [];
  manager = new AsyncWakeupManager({ store, onWakeup: (ev) => wakeups.push(ev) });

  const now = Date.now();
  const wait = manager.create({
    label: "等待 uxarts-agents MR !780 合入 master",
    wakePrompt: "核实 MR !780 已合并后清理隔离工作树并交付收尾报告。",
    channelId: "channel:general",
    agentId: "agent:sec",
    rootTaskId: "matter-780",
    maxDurationSec: 3600,
    maxProgressWakeups: 2,
    defaultCwd: dir,
    triggers: [
      {
        kind: "command_poll",
        role: "primary",
        label: "GitLab MR !780 状态轮询",
        intervalSec: 60,
        config: {
          command: process.platform === "win32" ? "type mr-status.txt" : "cat mr-status.txt",
          matchMode: "regex_match",
          matchPattern: "merged|closed",
        },
      },
      {
        kind: "connector_event",
        role: "progress",
        label: "知擎 A2A 群 @砚仔回复",
        branchHint: "若仅回复已通知小六，同步进展后继续等待；若明确合并或拒绝则核实结案。",
        config: {
          platform: "feishu",
          externalChatId: "oc_a2a",
          senderMatch: "砚仔",
          textPattern: "780|合并|小六",
        },
      },
    ],
  }, now);

  assert.equal(wait.triggers?.length, 2);
  assert.equal(manager.listActiveForMatter("matter-780").length, 1);

  // 1. Progress message wakes with triggerReason="progress" while keeping wait + primary poll ACTIVE!
  const hit1 = manager.handleConnectorEvent({
    externalEventId: "evt-ack-1",
    platform: "feishu",
    endpointId: "ep-feishu",
    externalChatId: "oc_a2a",
    chatTitle: "知擎 A2A",
    senderName: "砚仔",
    text: "收到，已通知小六处理 !780",
    timestamp: now + 10_000,
  });
  assert.equal(hit1, 1);
  assert.equal(wakeups.length, 1);
  assert.equal(wakeups[0].triggerReason, "progress");
  assert.equal(wakeups[0].matchedTrigger?.role, "progress");
  assert.equal(wakeups[0].watch.status, "active");
  assert.equal(wakeups[0].watch.progressWakeupCount, 1);
  const progressPrompt = buildWakeupWatchPrompt(wakeups[0]);
  assert.ok(progressPrompt.includes("其余触发通道仍保持值守"));
  assert.ok(progressPrompt.includes("若仅回复已通知小六"));
  assert.equal(manager.listActiveForMatter("matter-780").length, 1);

  // 2. Second progress message exhausts maxProgressWakeups=2 on progress channel only; primary stays active!
  manager.handleConnectorEvent({
    externalEventId: "evt-ack-2",
    platform: "feishu",
    endpointId: "ep-feishu",
    externalChatId: "oc_a2a",
    chatTitle: "知擎 A2A",
    senderName: "砚仔",
    text: "小六正在看 !780",
    timestamp: now + 20_000,
  });
  assert.equal(wakeups.length, 2);
  const afterCap = manager.getSummary(wait.watchId);
  assert.equal(afterCap?.status, "active");
  assert.equal(afterCap?.triggers?.find((tr) => tr.role === "progress")?.status, "triggered");
  assert.equal(afterCap?.triggers?.find((tr) => tr.role === "primary")?.status, "active");

  // 3. Primary poll matches "merged" -> settles entire wait!
  writeFileSync(statusFile, "merged\n", "utf8");
  const primaryId = wait.triggers.find((tr) => tr.role === "primary").triggerId;
  const res = await manager.checkNow(wait.watchId, primaryId);
  assert.equal(res.matched, true);
  assert.equal(wakeups.length, 3);
  assert.equal(wakeups[2].triggerReason, "matched");
  assert.equal(wakeups[2].watch.status, "triggered");
  assert.equal(manager.listActiveForMatter("matter-780").length, 0);

  // 4. Unified TTL on a multi-trigger wait emits ONLY ONE timeout wakeup!
  const timeoutWait = manager.create({
    label: "统一超时验证",
    wakePrompt: "超时汇报",
    channelId: "channel:general",
    agentId: "agent:sec",
    rootTaskId: "matter-ttl",
    maxDurationSec: 120,
    triggers: [
      { kind: "webhook_signal", label: "回调通道", config: {} },
      { kind: "connector_event", label: "群消息通道", config: { platform: "feishu", textPattern: "done" } },
    ],
  }, now);
  const beforeTimeoutCount = wakeups.length;
  await manager.tickDue(now + 125_000);
  assert.equal(wakeups.length, beforeTimeoutCount + 1, "multi-trigger wait must emit exactly 1 timeout wakeup");
  assert.equal(wakeups[beforeTimeoutCount].triggerReason, "timeout");
  assert.equal(manager.getSummary(timeoutWait.watchId)?.status, "expired");
  assert.ok(manager.getSummary(timeoutWait.watchId)?.triggers?.every((tr) => tr.status === "expired"));
});

test("convergenceMode='all' waits for all prerequisite triggers before emitting one aggregated wakeup, and per-trigger cancel works", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-aw-all-"));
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

  const wait = manager.create({
    label: "等待双站审批均通过",
    wakePrompt: "双站均批后开始发布",
    convergenceMode: "all",
    channelId: "channel:general",
    agentId: "agent:ops",
    rootTaskId: "matter-dual",
    triggers: [
      { kind: "webhook_signal", label: "BU1 审批回调", config: {} },
      { kind: "webhook_signal", label: "BU5 审批回调", config: {} },
    ],
  });
  assert.equal(wait.triggers?.length, 2);

  // Fire first trigger -> satisfied, no wakeup yet
  const r1 = manager.signalByWatchId(wait.triggers[0].triggerId, { site: "BU1", ok: true });
  assert.equal(r1.ok, true);
  assert.equal(wakeups.length, 0);
  const mid = manager.getSummary(wait.watchId);
  assert.equal(mid?.status, "active");
  assert.equal(mid?.triggers?.[0].status, "satisfied");
  assert.equal(mid?.triggers?.[1].status, "active");

  // Fire second trigger -> both satisfied -> single aggregated wakeup!
  const r2 = manager.signalByWatchId(wait.triggers[1].triggerId, { site: "BU5", ok: true });
  assert.equal(r2.ok, true);
  assert.equal(wakeups.length, 1);
  assert.equal(wakeups[0].watch.status, "triggered");
  assert.ok(wakeups[0].evidence?.includes("BU1"));
  assert.ok(wakeups[0].evidence?.includes("BU5"));

  // Per-trigger disable keeps wait active until last active trigger is disabled
  const wait2 = manager.create({
    label: "按通道停用验证",
    wakePrompt: "继续",
    channelId: "channel:general",
    agentId: "agent:ops",
    triggers: [
      { kind: "webhook_signal", label: "通道 A", config: {} },
      { kind: "webhook_signal", label: "通道 B", config: {} },
    ],
  });
  const afterDisableOne = manager.cancel(wait2.watchId, "停用通道 A", { triggerId: wait2.triggers[0].triggerId });
  assert.equal(afterDisableOne?.status, "active");
  assert.equal(afterDisableOne?.triggers?.[0].status, "cancelled");
  assert.equal(afterDisableOne?.triggers?.[1].status, "active");

  const afterDisableLast = manager.cancel(wait2.watchId, "停用通道 B", { triggerId: wait2.triggers[1].triggerId });
  assert.equal(afterDisableLast?.status, "cancelled");
});

test("MCP wakeup_watch_create supports multi-trigger triggers[], waitId append, per-trigger cancel, and readonly guard on nested command_poll", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-aw-mcp-multi-"));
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
  const matter = store.createBackgroundTask({
    requestId: "req-mcp-multi",
    orgId,
    title: "MCP 多触发器验证",
    text: "测试多触发器",
    channelId: "channel:general",
    ownerAgentId: secretary.id,
    assigneeAgentId: secretary.id,
    taskKind: "matter",
  });
  const issued = await mcp.issueToken({
    runId: "run-mcp-multi-1",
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

  // 1. Single MCP call creates 1 wait with 2 triggers
  const created = parseMcpToolResult(await mcpRpc(issued.url, issued.token, "tools/call", {
    name: "wakeup_watch_create",
    arguments: {
      label: "等待 MR !780 合入",
      wakePrompt: "核实合并并收尾",
      triggers: [
        { kind: "command_poll", role: "primary", label: "MR 轮询", command: "echo opened", matchMode: "regex_match", matchPattern: "merged" },
        { kind: "connector_event", role: "progress", label: "飞书回执", platform: "feishu", textPattern: "780" },
      ],
    },
  }));
  assert.equal(created.ok, true);
  assert.equal(created.watch.triggers.length, 2);
  assert.equal(created.watch.triggers[0].role, "primary");
  assert.equal(created.watch.triggers[1].role, "progress");

  // 2. Append a 3rd webhook trigger onto the same wait via waitId
  const appended = parseMcpToolResult(await mcpRpc(issued.url, issued.token, "tools/call", {
    name: "wakeup_watch_create",
    arguments: {
      waitId: created.watch.watchId,
      triggers: [{ kind: "webhook_signal", role: "fallback", label: "CI 回调" }],
    },
  }));
  assert.equal(appended.ok, true);
  assert.equal(appended.watch.watchId, created.watch.watchId);
  assert.equal(appended.watch.triggers.length, 3);

  // 3. Cancel a single trigger via triggerId while keeping the wait active
  const progressTrigId = created.watch.triggers[1].triggerId;
  const cancelledOne = parseMcpToolResult(await mcpRpc(issued.url, issued.token, "tools/call", {
    name: "wakeup_watch_cancel",
    arguments: { watchId: created.watch.watchId, triggerId: progressTrigId },
  }));
  assert.equal(cancelledOne.cancelled, true);
  assert.equal(cancelledOne.watch.status, "active");
  assert.equal(cancelledOne.watch.triggers.find((tr) => tr.triggerId === progressTrigId).status, "cancelled");

  // 4. Readonly agent is blocked even when command_poll is nested inside triggers[]
  const readonlyAgent = { ...secretary, executionSafetyMode: "readonly" };
  const roIssued = await mcp.issueToken({
    runId: "run-ro-multi",
    channelId: "channel:general",
    agentId: readonlyAgent.id,
    role: "member",
    agent: readonlyAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  await assert.rejects(async () => {
    parseMcpToolResult(await mcpRpc(roIssued.url, roIssued.token, "tools/call", {
      name: "wakeup_watch_create",
      arguments: {
        label: "只读拦截嵌套命令",
        wakePrompt: "继续",
        triggers: [
          { kind: "connector_event", platform: "feishu", textPattern: "ok" },
          { kind: "command_poll", command: "echo hi" },
        ],
      },
    }));
  }, /readonly/);

  // 5. Cross-Matter IDOR isolation: a second Matter sharing channel:general cannot attach to or cancel Matter 1's wait/triggers
  const matter2 = store.createBackgroundTask({
    requestId: "req-mcp-multi-2",
    orgId,
    title: "另一个隔离任务",
    text: "隔离测试",
    channelId: "channel:general",
    ownerAgentId: secretary.id,
    assigneeAgentId: secretary.id,
    taskKind: "matter",
  });
  const issued2 = await mcp.issueToken({
    runId: "run-mcp-multi-2",
    channelId: "channel:general",
    agentId: secretary.id,
    taskId: matter2.id,
    rootTaskId: matter2.id,
    role: "member",
    agent: secretary,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const waitOnMatter2 = parseMcpToolResult(await mcpRpc(issued2.url, issued2.token, "tools/call", {
    name: "wakeup_watch_create",
    arguments: {
      label: "任务2等待",
      wakePrompt: "继续任务2",
      triggers: [{ kind: "webhook_signal", label: "任务2回调" }],
    },
  }));
  assert.equal(waitOnMatter2.ok, true);

  // Matter 2 cannot append a trigger to Matter 1's waitId even though both share channel:general
  await assert.rejects(async () => {
    parseMcpToolResult(await mcpRpc(issued2.url, issued2.token, "tools/call", {
      name: "wakeup_watch_create",
      arguments: {
        waitId: created.watch.watchId,
        triggers: [{ kind: "webhook_signal", label: "越权挂载" }],
      },
    }));
  }, /无权|不在当前/);

  // Matter 2 cannot cancel Matter 1's waitId directly
  await assert.rejects(async () => {
    parseMcpToolResult(await mcpRpc(issued2.url, issued2.token, "tools/call", {
      name: "wakeup_watch_cancel",
      arguments: { watchId: created.watch.watchId },
    }));
  }, /无权|不在当前/);

  // Matter 2 cannot cancel Matter 1's triggerId by passing Matter 2's own watchId (cross-wait triggerId IDOR)
  const victimTriggerId = created.watch.triggers[0].triggerId;
  await assert.rejects(async () => {
    parseMcpToolResult(await mcpRpc(issued2.url, issued2.token, "tools/call", {
      name: "wakeup_watch_cancel",
      arguments: { watchId: waitOnMatter2.watch.watchId, triggerId: victimTriggerId },
    }));
  }, /无权|不存在|不属于/);
  assert.equal(
    engine.asyncWakeups.getSummary(created.watch.watchId)?.triggers?.find((tr) => tr.triggerId === victimTriggerId)?.status,
    "active",
    "victim trigger must remain active after cross-wait cancel attempt",
  );
  await assert.rejects(
    () => engine.asyncWakeups.checkNow(waitOnMatter2.watch.watchId, victimTriggerId),
    /不属于/,
  );

  // 5b. Direct-chat <-> Matter strict isolation on shared channel:general
  const directIssued = await mcp.issueToken({
    runId: "run-mcp-direct-1",
    channelId: "channel:general",
    agentId: secretary.id,
    role: "member",
    agent: secretary,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const directWait = parseMcpToolResult(await mcpRpc(directIssued.url, directIssued.token, "tools/call", {
    name: "wakeup_watch_create",
    arguments: {
      label: "直聊等待单",
      wakePrompt: "继续直聊",
      triggers: [{ kind: "webhook_signal", label: "直聊回调" }],
    },
  }));
  assert.equal(directWait.ok, true);

  // Direct-chat wakeup_watch_list MUST NOT leak Matter waits sharing channel:general
  const directListed = parseMcpToolResult(await mcpRpc(directIssued.url, directIssued.token, "tools/call", {
    name: "wakeup_watch_list",
    arguments: {},
  }));
  assert.deepEqual(directListed.watches.map((w) => w.watchId), [directWait.watch.watchId]);

  // Matter 1 MUST NOT attach to or cancel Direct-chat wait even though both share channel:general
  await assert.rejects(async () => {
    parseMcpToolResult(await mcpRpc(issued.url, issued.token, "tools/call", {
      name: "wakeup_watch_create",
      arguments: {
        waitId: directWait.watch.watchId,
        triggers: [{ kind: "webhook_signal", label: "跨作用域挂载" }],
      },
    }));
  }, /无权|不在当前/);
  await assert.rejects(async () => {
    parseMcpToolResult(await mcpRpc(issued.url, issued.token, "tools/call", {
      name: "wakeup_watch_cancel",
      arguments: { watchId: directWait.watch.watchId },
    }));
  }, /无权|不在当前/);

  // 6. Organization purge cleans up wakeup_waits and cascades to wakeup_triggers
  const extraOrg = store.workspace.upsertOrganization({ name: "临时待删空间", activate: false });
  const extraAgent = store.workspace.upsertAgent({ orgId: extraOrg.id, name: "待删伙伴" });
  const extraChannel = store.workspace.ensureAgentDirectChannel(extraAgent);
  const extraWait = engine.asyncWakeups.create({
    label: "随空间删除的等待",
    wakePrompt: "继续",
    channelId: extraChannel.id,
    agentId: extraAgent.id,
    triggers: [{ kind: "webhook_signal", label: "回调", config: {} }],
  });
  assert.ok(store.asyncWakeups.getWait(extraWait.watchId));
  assert.equal(store.asyncWakeups.listTriggersForWait(extraWait.watchId).length, 1);
  store.purgeOrganization(extraOrg.id);
  assert.equal(store.asyncWakeups.getWait(extraWait.watchId), undefined);
  assert.equal(store.asyncWakeups.listTriggersForWait(extraWait.watchId).length, 0);
});

test("prerequisite gating under 'any', 'all' settlement on cancel/error, wait-level progress cap, and timer waitId TTL extension", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-aw-edge-"));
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
  const now = Date.now();

  // 1. Prerequisite + primary + fallback under convergenceMode='any':
  //    primary fires first -> waits for prerequisite; prerequisite fires -> settles & cancels fallback while keeping prerequisite & primary satisfied.
  const prereqWait = manager.create({
    label: "前置条件门槛验证",
    wakePrompt: "CI 与审批均通过后继续",
    convergenceMode: "any",
    channelId: "channel:general",
    agentId: "agent:ops",
    triggers: [
      { kind: "webhook_signal", role: "prerequisite", label: "CI 绿灯", config: {} },
      { kind: "webhook_signal", role: "primary", label: "人工批准", config: {} },
      { kind: "webhook_signal", role: "fallback", label: "兜底回调", config: {} },
    ],
  }, now);
  const [preTrig, priTrig, fbTrig] = prereqWait.triggers;
  manager.signalByWatchId(priTrig.triggerId, { approved: true });
  assert.equal(wakeups.length, 0, "primary must wait for unmet prerequisite under convergenceMode='any'");
  assert.equal(manager.getSummary(prereqWait.watchId)?.status, "active");
  assert.equal(manager.getSummary(prereqWait.watchId)?.triggers?.find((tr) => tr.triggerId === priTrig.triggerId)?.status, "satisfied");

  manager.signalByWatchId(preTrig.triggerId, { ci: "passed" });
  assert.equal(wakeups.length, 1, "wait must settle once prerequisite completes after primary");
  assert.equal(wakeups[0].triggerReason, "matched");
  const settledPrereq = manager.getSummary(prereqWait.watchId);
  assert.equal(settledPrereq?.status, "triggered");
  assert.equal(settledPrereq?.triggers?.find((tr) => tr.triggerId === preTrig.triggerId)?.status, "triggered");
  assert.equal(settledPrereq?.triggers?.find((tr) => tr.triggerId === priTrig.triggerId)?.status, "triggered");
  assert.equal(settledPrereq?.triggers?.find((tr) => tr.triggerId === fbTrig.triggerId)?.status, "cancelled");

  // 2. convergenceMode='all' settles cleanly when remaining unmet trigger is cancelled
  const allCancelWait = manager.create({
    label: "全量汇聚取消单通道验证",
    wakePrompt: "继续发布",
    convergenceMode: "all",
    channelId: "channel:general",
    agentId: "agent:ops",
    triggers: [
      { kind: "webhook_signal", role: "primary", label: "通道1", config: {} },
      { kind: "webhook_signal", role: "primary", label: "通道2", config: {} },
    ],
  }, now);
  manager.signalByWatchId(allCancelWait.triggers[0].triggerId, { step1: "ok" });
  assert.equal(wakeups.length, 1);
  const afterCancelSecond = manager.cancel(allCancelWait.watchId, "跳过通道2", {
    triggerId: allCancelWait.triggers[1].triggerId,
  });
  assert.equal(afterCancelSecond?.status, "triggered", "cancelling last remaining required trigger when others are satisfied must settle the wait");
  assert.equal(wakeups.length, 2);
  assert.equal(wakeups[1].triggerReason, "matched");

  // 3. convergenceMode='all' transitions to failed when a required trigger hits error_threshold
  const allErrWait = manager.create({
    label: "全量汇聚失败收敛验证",
    wakePrompt: "处理故障",
    convergenceMode: "all",
    channelId: "channel:general",
    agentId: "agent:ops",
    defaultCwd: dir,
    triggers: [
      { kind: "webhook_signal", role: "primary", label: "已满足通道", config: {} },
      {
        kind: "command_poll",
        role: "primary",
        label: "坏命令轮询",
        intervalSec: 60,
        maxConsecutiveErrors: 1,
        config: { command: "exit 2", matchMode: "regex_match", matchPattern: "ready" },
      },
    ],
  }, now);
  manager.signalByWatchId(allErrWait.triggers[0].triggerId, { ready: true });
  await manager.checkNow(allErrWait.watchId, allErrWait.triggers[1].triggerId);
  assert.equal(wakeups.length, 3);
  assert.equal(wakeups[2].triggerReason, "error_threshold");
  assert.equal(manager.getSummary(allErrWait.watchId)?.status, "failed");

  // 4. Wait-level maxProgressWakeups caps combined hits across multiple progress triggers
  const multiProgWait = manager.create({
    label: "双进展通道上限验证",
    wakePrompt: "继续",
    maxProgressWakeups: 2,
    channelId: "channel:general",
    agentId: "agent:ops",
    triggers: [
      { kind: "webhook_signal", role: "primary", label: "主完成通道", config: {} },
      { kind: "webhook_signal", role: "progress", label: "进展A", config: {} },
      { kind: "webhook_signal", role: "progress", label: "进展B", config: {} },
    ],
  }, now);
  manager.signalByWatchId(multiProgWait.triggers[1].triggerId, { msg: "a1" });
  manager.signalByWatchId(multiProgWait.triggers[2].triggerId, { msg: "b1" });
  const afterProgCap = manager.getSummary(multiProgWait.watchId);
  assert.equal(afterProgCap?.status, "active");
  assert.equal(afterProgCap?.progressWakeupCount, 2);
  assert.equal(afterProgCap?.triggers?.[1].status, "triggered");
  assert.equal(afterProgCap?.triggers?.[2].status, "triggered");
  assert.equal(afterProgCap?.triggers?.[0].status, "active");

  // 5. Appending a timer via waitId extends wait.expiresAt past wakeAt
  const baseWait = manager.create({
    label: "追加定时器延长过期时间",
    wakePrompt: "兜底检查",
    maxDurationSec: 300,
    channelId: "channel:general",
    agentId: "agent:ops",
    triggers: [{ kind: "webhook_signal", role: "primary", label: "回调", config: {} }],
  }, now);
  const originalExpiresAt = baseWait.expiresAt;
  const extended = manager.create({
    waitId: baseWait.watchId,
    label: baseWait.label,
    wakePrompt: baseWait.wakePrompt,
    channelId: "channel:general",
    agentId: "agent:ops",
    triggers: [{ kind: "timer", role: "fallback", label: "1小时兜底定时", config: { delaySec: 3600 } }],
  }, now);
  assert.ok((extended.expiresAt ?? 0) > (originalExpiresAt ?? 0), "appending a longer timer trigger must extend wait expiresAt");
  const timerTrig = extended.triggers?.find((tr) => tr.kind === "timer");
  assert.ok((extended.expiresAt ?? 0) > (timerTrig?.nextCheckAt ?? 0));
});
