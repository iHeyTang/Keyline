import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

// Real dispatch checks and database, in-memory plugin only. Never connect to a live account.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-receipts-"));
  const platform = "ext:keyline-test-receipt";
  const sent = [];
  const plugin = {
    platform, label: "Fixture", capabilities: { role: "im_chat", outbound: { canSendProactive: true } },
    async send(ctx, target, message) {
      sent.push({ target, message });
      return { externalMessageId: "ok-" + sent.length, chunksSent: 1 };
    },
  };
  function open() {
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({}), () => {});
    engine.tickBackground = () => {};
    engine.connectors.startAllEnabled = async () => {};
    engine.connectors.registerPlugin(plugin, { platform, name: "Fixture", shortName: "Test", role: "im_chat",
      isBuiltin: false, supportsGroups: true, supportsRemoteApproval: false });
    return { store, engine };
  }
  let { store, engine } = open();
  const agent = store.workspace.listAgents()[0];
  const { endpoint, binding } = store.connectors.upsertPartnerConnector({
    agentId: agent.id, platform, enabled: true, label: "我的通知",
    scope: { allowDm: true, dmPolicy: "open" }, config: { ownerOpenIds: ["admin"] },
    externalAppId: "A", modes: ["interactive"], outboundPolicy: "auto_in_allowlist",
  });
  const base = { title: "核对库存", text: "对账", startsAt: Date.now() + 3_600_000, cadence: "daily",
    timeZone: "Asia/Shanghai", notifyConnectorBindingId: binding.id, onlyNotifyOnChange: true };
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function queueAutomatic(rule) {
    const { nextAt } = store.background.schedule(rule.id);
    assert.ok(store.materializeSchedules(nextAt));
    const task = store.background.scheduleHistory(rule.id).find(run => run.scheduledAt === nextAt);
    assert.equal(task.status, "queued");
    return task;
  }
  return { dir, store, engine, plugin, sent, endpoint, binding, base, agent,
    async restart() {
      await engine.close();
      store.close();
      ({ store, engine } = open());
      return { store, engine };
    },
    schedule: options => engine.handle("schedule_create", { ...base, ...options }),
    get: taskId => engine.handle("automation_delivery_get", { taskId }),
    retry: ({ taskId, updatedAt }) => engine.handle("automation_delivery_retry", { taskId, updatedAt }),
    confirm: ({ taskId, updatedAt }, received) => engine.handle("automation_delivery_confirm", { taskId, updatedAt, received }),
    queueAutomatic,
    beginAutomatic(task) { engine.deliveries.begin(task); },
    async finishAutomatic(task, text) {
      store.background.updateMatterMeta(task.id, {
        status: "completed", matterPhase: "completed", bossSummary: text, finishedAt: Date.now(),
      }, Date.now());
      engine.handleAutomationTaskFinished(task.id, "completed", text);
      await settle();
      return store.db.prepare(`SELECT config_key, result_hash, history_only FROM schedule_run_results
        WHERE task_id = ?`).get(task.id);
    },
    async run(rule, text = "需补货 20 箱") {
      const task = store.runScheduleNow(rule.id);
      store.background.updateMatterMeta(task.id, {
        status: "completed", matterPhase: "completed", bossSummary: text, finishedAt: Date.now(),
      }, Date.now());
      engine.handleAutomationTaskFinished(task.id, "completed", text);
      await settle();
      return task.id;
    },
  };
}

test("local result equality survives restart and excludes manual runs from classification", async t => {
  const { schedule, get, run, queueAutomatic, beginAutomatic, finishAutomatic, restart } = fixture(t);
  const rule = schedule({ notifyConnectorBindingId: undefined });
  const first = queueAutomatic(rule);
  beginAutomatic(first);
  const original = await finishAutomatic(first, "库存正常");
  assert.ok(original.result_hash);
  assert.equal(original.history_only, 0);
  assert.equal(get(first.id), null);

  const { store } = await restart();
  const manual = await run(rule, "另一个结果");
  assert.equal(store.db.prepare("SELECT history_only FROM schedule_run_results WHERE task_id = ?").get(manual), undefined);
  const second = queueAutomatic(rule);
  beginAutomatic(second);
  const unchanged = await finishAutomatic(second, " 库存正常 ");
  assert.equal(unchanged.result_hash, original.result_hash);
  assert.equal(unchanged.history_only, 1);
  assert.ok(store.background.scheduleHistory(rule.id).some(task => task.id === second.id));
  assert.equal(get(second.id), null);
});

test("editing and restoring the same rule while a run is active invalidates its comparison", async t => {
  const { store, base, schedule, run, queueAutomatic, beginAutomatic, finishAutomatic } = fixture(t);
  const rule = schedule({ notifyConnectorBindingId: undefined });
  const first = queueAutomatic(rule);
  beginAutomatic(first);
  assert.equal((await finishAutomatic(first, "库存正常")).history_only, 0);
  const inflight = queueAutomatic(rule);
  beginAutomatic(inflight);
  const restored = { ...base, notifyConnectorBindingId: undefined };
  store.background.updateSchedule(rule.id, { ...restored, text: "调整检查范围" }, Date.now());
  store.background.updateSchedule(rule.id, restored, Date.now());
  const unverified = await finishAutomatic(inflight, "库存正常");
  assert.equal(unverified.result_hash, null);
  assert.equal(unverified.history_only, 0);

  await run(rule, "库存正常");
  const next = queueAutomatic(rule);
  beginAutomatic(next);
  assert.equal((await finishAutomatic(next, "库存正常")).history_only, 0);
  const afterBaseline = queueAutomatic(rule);
  beginAutomatic(afterBaseline);
  assert.equal((await finishAutomatic(afterBaseline, "库存正常")).history_only, 1);
});

test("a duplicate local result cannot erase a separate notification failure", async t => {
  const { store, schedule, get, queueAutomatic, beginAutomatic, finishAutomatic, endpoint } = fixture(t);
  store.connectors.setEndpointEnabled(endpoint.id, false);
  const rule = schedule();
  const first = queueAutomatic(rule);
  beginAutomatic(first);
  assert.equal((await finishAutomatic(first, "库存正常")).history_only, 0);
  assert.equal(get(first.id).status, "failed");
  const second = queueAutomatic(rule);
  beginAutomatic(second);
  assert.equal((await finishAutomatic(second, "库存正常")).history_only, 1);
  assert.equal(get(second.id).status, "failed");
  assert.equal(get(first.id).status, "failed");
});

test("only unchanged automatic completions suppress the separate owner DM handoff", async t => {
  const { store, engine, schedule, queueAutomatic, beginAutomatic, endpoint, plugin, sent } = fixture(t);
  engine.connectors.registerPlugin(plugin, { platform: endpoint.platform, name: "Fixture", shortName: "Test", role: "im_chat",
    isBuiltin: false, supportsGroups: true, supportsRemoteApproval: true });
  store.connectors.rememberChatOrigin(endpoint);
  store.connectors.patchEndpointConfig(endpoint.id, { ownerDmChatId: "remote-owner" });
  store.workspace.setWorkspaceSettingJson("remote_approval_delivery", {
    mode: "connector", endpointId: endpoint.id, syncMatterHandoffs: true, handoffDelaySeconds: 0,
  });
  const rule = schedule({ notifyConnectorBindingId: undefined });
  async function finish(text, automatic = true) {
    const task = automatic ? queueAutomatic(rule) : store.runScheduleNow(rule.id);
    beginAutomatic(task);
    const now = Date.now();
    store.background.updateMatterMeta(task.id, { status: "completed", finishedAt: now }, now);
    engine.finishBackgroundTaskRun(task.id, "completed", text, true);
    await settle();
    return task;
  }

  const first = await finish("库存\n  OK");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].target.externalChatId, "remote-owner");
  assert.notEqual(first.channelId, "remote-owner");
  const unchanged = await finish("库存\r\n  OK");
  assert.equal(sent.length, 1);
  assert.equal(store.background.isQuietScheduleRun(unchanged.id), true);
  // Leading spaces inside the report can carry meaning.
  await finish("库存\n OK");
  assert.equal(sent.length, 2);
  await finish("库存\n OK", false);
  assert.equal(sent.length, 3);
});

test("acknowledgements alone advance the baseline and unchanged summaries never send twice", async t => {
  const { store, engine, schedule, get, run, sent } = fixture(t);
  const rule = schedule();
  const id = await run(rule);
  const receipt = get(id);
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.attempts, 1);
  assert.equal(receipt.destination, "我的通知");
  assert.equal(receipt.externalMessageId, "ok-1");
  assert.equal(receipt.canRetry, false);
  assert.ok(store.background.schedule(rule.id).lastResultHash);
  const list = engine.handle("automation_tasks_list", { ruleId: rule.id, ruleKind: "schedule" });
  assert.deepEqual(list.find(item => item.task.id === id).automationDelivery, receipt);
  engine.handleAutomationTaskFinished(id, "completed", "需补货 20 箱");
  const second = await run(rule, "需补货  20 箱");
  assert.equal(get(second).status, "unchanged");
  assert.equal(sent.length, 1);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM automation_deliveries WHERE payload IS NOT NULL").get().n, 0);
});

test("an offline notification survives restart and permits one explicit retry without rerunning the task", async t => {
  const { store, endpoint, schedule, get, run, retry, restart, sent } = fixture(t);
  const rule = schedule();
  store.connectors.setEndpointEnabled(endpoint.id, false);
  const id = await run(rule);
  assert.equal(get(id).status, "failed");
  assert.equal(get(id).canRetry, false);
  assert.equal(get(id).action, "reconnect");
  assert.equal(store.background.schedule(rule.id).lastResultHash, undefined);
  const reopened = await restart();
  reopened.store.connectors.setEndpointEnabled(endpoint.id, true);
  const prior = get(id);
  assert.equal(prior.canRetry, true);
  assert.match(prior.reason, /已恢复/);
  assert.equal(prior.action, undefined);
  assert.throws(() => retry({ ...prior, updatedAt: prior.updatedAt - 1 }), /刷新/);
  const sending = retry(prior);
  assert.equal(get(id).status, "sending");
  assert.throws(() => retry(prior), /刷新/);
  const result = await sending;
  assert.equal(result.status, "accepted");
  assert.match(sent[0].message.text, /需补货 20 箱/);
  assert.equal(sent.length, 1);
  assert.equal(reopened.store.background.scheduleHistory(rule.id).length, 1);
  assert.ok(reopened.store.background.schedule(rule.id).lastResultHash);
});

for (const received of [true, false]) {
  test("uncertain submission is never automatically retried; user confirms received=" + received, async t => {
    const { sent, plugin, schedule, get, run, retry, confirm, store } = fixture(t);
    const send = plugin.send;
    plugin.send = async (...args) => { await send(...args); throw new Error("https://secret.invalid/very-private"); };
    const rule = schedule({ onlyNotifyOnChange: false });
    const id = await run(rule);
    const prior = get(id);
    assert.equal(prior.status, "unknown");
    assert.equal(prior.action, "verify");
    assert.equal(prior.canRetry, false);
    assert.doesNotMatch(JSON.stringify(prior), /very-private/);
    assert.throws(() => retry(prior), /刷新/);
    plugin.send = send;
    assert.equal(get(await run(rule)).status, "unchanged");
    assert.equal(sent.length, 1);
    const next = confirm(prior, received);
    assert.equal(next.manuallyConfirmed, true);
    assert.throws(() => confirm(prior, received), /刷新/);
    if (received) {
      assert.equal(next.status, "accepted");
      assert.ok(store.background.schedule(rule.id).lastResultHash);
      assert.equal(next.externalMessageId, undefined);
    } else {
      assert.equal(next.status, "failed");
      assert.equal(next.canRetry, true);
      await run(rule);
      assert.equal(sent.length, 1);
      assert.equal((await retry(next)).status, "accepted");
      assert.equal(sent.length, 2);
    }
  });
}

for (const change of ["account", "chat", "binding", "remove", "space"]) {
  test("retry refuses a changed " + change, async t => {
    const { store, engine, schedule, get, run, retry, sent, endpoint, binding, base } = fixture(t);
    const rule = schedule();
    store.connectors.setEndpointEnabled(endpoint.id, false);
    const id = await run(rule);
    store.connectors.setEndpointEnabled(endpoint.id, true);
    const receipt = get(id);
    assert.equal(receipt.canRetry, true);
    if (change === "account") store.connectors.updateEndpointIdentity(endpoint.id, { externalAppId: "B" });
    if (change === "binding") store.connectors.setBindingEnabled(binding.id, false);
    if (change === "chat") engine.handle("schedule_update", { ...base, scheduleId: rule.id, notifyExternalChatId: "other" });
    if (change === "remove") store.connectors.deleteBinding(binding.id);
    if (change === "space") {
      assert.throws(() => engine.handle("automation_delivery_retry", { ...receipt, orgId: "other" }), /空间/);
    } else {
      assert.equal(get(id).canRetry, false);
      assert.throws(() => retry(receipt), /目标|权限/);
    }
    assert.equal(sent.length, 0);
  });
}

test("revoking permission between authentication and plugin submission leaves a retryable draft", async t => {
  const { store, engine, schedule, get, run, sent, binding } = fixture(t);
  const rule = schedule();
  const auth = engine.connectors.checkPersonalAccount.bind(engine.connectors);
  engine.connectors.checkPersonalAccount = async (...args) => {
    await auth(...args);
    store.connectors.setBindingEnabled(binding.id, false);
  };
  const id = await run(rule);
  assert.equal(get(id).status, "failed");
  assert.equal(get(id).action, "check_target");
  assert.equal(sent.length, 0);
  store.connectors.setBindingEnabled(binding.id, true);
  assert.equal(get(id).canRetry, true);
});

test("a new successful summary supersedes an older failure and disables duplicate manual retry", async t => {
  const { store, schedule, get, run, sent, retry, endpoint } = fixture(t);
  const rule = schedule();
  store.connectors.setEndpointEnabled(endpoint.id, false);
  const failed = await run(rule);
  store.connectors.setEndpointEnabled(endpoint.id, true);
  const old = get(failed);
  assert.equal(get(await run(rule)).status, "accepted");
  assert.equal(get(failed).canRetry, false);
  assert.throws(() => retry(old), /已有更新/);
  assert.equal(sent.length, 1);
});

test("the folder watcher uses the same receipt, preserving original body on retry", async t => {
  const { store, engine, get, retry, sent, binding, endpoint, dir } = fixture(t);
  const watcher = store.background.createWatcher({ title: "本地报表", folderPath: dir, promptTemplate: "", toolId: "sales",
    notifyConnectorBindingId: binding.id }, Date.now());
  store.connectors.setEndpointEnabled(endpoint.id, false);
  store.workspace.getTool = () => ({ title: "销量" });
  engine.executeRegisteredTool = async () => ({ output: "SKU-001 缺货" });
  await engine.handleWatcherNewFile({ watcher, filePath: join(dir, "test.csv"), fileName: "test.csv", relativePath: "test.csv", size: 20 });
  const items = engine.handle("automation_tasks_list", { ruleId: watcher.id, ruleKind: "watcher" });
  assert.equal(items[0].automationDelivery.status, "failed");
  store.connectors.setEndpointEnabled(endpoint.id, true);
  const received = await retry(get(items[0].task.id));
  assert.equal(received.status, "accepted");
  assert.equal(sent.length, 1);
  assert.match(sent[0].message.text, /文件夹监听完成.*test.csv[\s\S]*SKU-001 缺货/);
});

for (const submitted of [false, true]) {
  test("recovery distinguishes interrupted preflight and submitted requests, submitted=" + submitted, async t => {
    const { store, get, schedule, run, restart, sent, endpoint } = fixture(t);
    const rule = schedule();
    store.connectors.setEndpointEnabled(endpoint.id, false);
    const id = await run(rule);
    store.connectors.setEndpointEnabled(endpoint.id, true);
    store.db.prepare("UPDATE automation_deliveries SET submitted = ?, status = 'sending' WHERE task_id = ?").run(Number(submitted), id);
    await restart();
    assert.equal(get(id).status, submitted ? "unknown" : "failed");
    assert.equal(get(id).canRetry, !submitted);
    assert.equal(sent.length, 0);
  });
}

function pipeline(t, options) {
  const f = fixture(t);
  const { store, engine, schedule, agent } = f;
  const rule = schedule({ text: "", toolId: "sales", onlyNotifyOnChange: false, ...options });
  store.workspace.getTool = () => ({ title: "销量" });
  const execute = async (output, automatic = false) => {
    engine.executeRegisteredTool = async () => ({ output });
    const task = automatic ? f.queueAutomatic(rule) : store.runScheduleNow(rule.id);
    await engine.executeScheduledPipelineTask(task, store.background.schedule(rule.id), [], task.channelId, agent);
    await settle();
    return store.background.task(task.id);
  };
  return { ...f, rule, execute };
}

test("a skipped automatic tool run stays in history without seeding the result baseline", async t => {
  const { store, execute, rule, sent } = pipeline(t, { onlyNotifyOnChange: true, toolGateMode: "always" });
  const first = await execute({ changeKey: "steady", summary: "库存正常" }, true);
  const skipped = await execute({ changeKey: "steady", skip: true, skipReason: "库存充足" }, true);
  const read = task => store.db.prepare(`SELECT history_only, result_hash FROM schedule_run_results
    WHERE task_id = ?`).get(task.id);
  assert.equal(read(first).history_only, 0);
  assert.equal(read(skipped).history_only, 1);
  assert.equal(read(skipped).result_hash, null);
  assert.equal(skipped.disposition, "closed");
  assert.ok(store.background.scheduleHistory(rule.id).some(task => task.id === skipped.id));
  const same = await execute({ changeKey: "steady", summary: "库存正常" }, true);
  assert.equal(read(same).history_only, 1);
  assert.equal(sent.length, 1);
});

test("a pure keyed tool suppresses changing timestamps and replays only the previous unsent body", async t => {
  const { store, rule, endpoint, sent, get, execute } = pipeline(t);
  store.connectors.setEndpointEnabled(endpoint.id, false);
  const first = await execute({ changeKey: "empty", summary: "原始报告" });
  assert.equal(get(first.id).status, "failed");
  assert.ok(store.background.schedule(rule.id).lastToolOutputHash);
  store.connectors.setEndpointEnabled(endpoint.id, true);
  const next = await execute({ changeKey: "empty", summary: "变更时间戳" });
  assert.match(next.bossSummary, /没有变化.*补发上次/);
  assert.equal(get(first.id).status, "accepted");
  assert.equal(sent.length, 1);
  assert.match(sent[0].message.text, /原始报告/);
  const quiet = await execute({ changeKey: "empty", summary: "变更时间戳二" });
  assert.equal(quiet.disposition, "closed");
  assert.ok(store.background.scheduleHistory(rule.id).some(run => run.id === quiet.id));
  assert.equal(sent.length, 1);
  await execute({ changeKey: "stocked", summary: "新报告" });
  assert.equal(sent.length, 2);
});

test("explicit skip with a business key wins even in always mode and legacy outputs stay untouched", async t => {
  const { sent, execute } = pipeline(t, { toolGateMode: "always" });
  const skipped = await execute({ changeKey: "none", skip: true, skipReason: "库存充足" });
  assert.equal(skipped.bossSummary, "库存充足");
  assert.equal(skipped.disposition, "closed");
  assert.equal(skipped.closedAt, skipped.finishedAt);
  assert.equal(sent.length, 0);
  await execute({ skip: true, summary: "旧版" });
  await execute({ changeKey: "none", summary: "首次" });
  await execute({ changeKey: "none", summary: "再次" });
  assert.equal(sent.length, 3);
});

test("an account switch while a tool runs must not redirect its result to the replacement", async t => {
  const { store, engine, agent, get, endpoint, sent, rule } = pipeline(t);
  const task = store.runScheduleNow(rule.id);
  engine.executeRegisteredTool = async () => {
    store.connectors.updateEndpointIdentity(endpoint.id, { externalAppId: "new" });
    return { output: { changeKey: "one", summary: "保密" } };
  };
  await engine.executeScheduledPipelineTask(task, store.background.schedule(rule.id), [], task.channelId, agent);
  assert.equal(sent.length, 0);
  assert.equal(get(task.id).canRetry, false);
  assert.equal(get(task.id).status, "failed");
  assert.equal(store.background.schedule(rule.id).lastToolOutputHash, undefined);
});

test("a late delivery acknowledgement cannot roll the change baseline back", async t => {
  const { store, get, schedule, run, sent, plugin } = fixture(t);
  const rule = schedule();
  const original = plugin.send;
  const wait = Promise.withResolvers();
  plugin.send = async (...args) => { await wait.promise; return original(...args); };
  const prior = await run(rule, "早班");
  assert.equal(get(prior).status, "sending");
  plugin.send = original;
  const later = await run(rule, "晚班");
  assert.equal(get(later).status, "accepted");
  const hash = store.background.schedule(rule.id).lastResultHash;
  wait.resolve();
  await settle();
  assert.equal(get(prior).status, "accepted");
  assert.equal(store.background.schedule(rule.id).lastResultHash, hash);
  assert.equal(get(await run(rule, "晚班")).status, "unchanged");
  assert.equal(sent.length, 2);
});

test("a scheduled failure alert cannot consume the successful result baseline", async t => {
  const { store, engine, get, schedule, run, sent } = fixture(t);
  const rule = schedule();
  await run(rule, "库存正常");
  const hash = store.background.schedule(rule.id).lastResultHash;
  const task = store.runScheduleNow(rule.id);
  store.failQueuedBackgroundTask(task.id, "文件临时不可用");
  engine.handleAutomationTaskFinished(task.id, "failed", "执行中断");
  await settle();
  assert.equal(get(task.id).status, "accepted");
  assert.match(sent[1].message.text, /定时任务异常[\s\S]*文件临时不可用/);
  assert.equal(store.background.schedule(rule.id).lastResultHash, hash);
});

test("a persisted target belonging to a different organization cannot receive the task", async t => {
  const { store, schedule, run, sent, get, endpoint } = fixture(t);
  const first = store.workspace.upsertOrganization({ name: "第一空间" });
  const agent = store.workspace.upsertAgent({ orgId: first.id, name: "受限伙伴", description: "受限" });
  const { binding } = store.connectors.upsertPartnerConnector({
    agentId: agent.id, platform: endpoint.platform, enabled: true, label: "第一空间通知",
    scope: { allowDm: true, dmPolicy: "open" }, config: { ownerOpenIds: ["admin"] },
    externalAppId: "B", modes: ["interactive"], outboundPolicy: "auto_in_allowlist",
  });
  const other = store.workspace.upsertOrganization({ name: "第二空间" });
  store.workspace.setActiveOrganizationId(other.id);
  const rule = schedule({ orgId: other.id, notifyConnectorBindingId: binding.id });
  const id = await run(rule);
  assert.equal(sent.length, 0);
  assert.equal(get(id).canRetry, false);
  assert.match(get(id).reason, /其他空间/);
});

test("a watcher target changed during local processing cannot receive the file", async t => {
  const { store, engine, sent, binding, endpoint, dir } = fixture(t);
  const watcher = store.background.createWatcher({ title: "本地报表", folderPath: dir, promptTemplate: "", toolId: "sales",
    notifyConnectorBindingId: binding.id }, Date.now());
  store.workspace.getTool = () => ({ title: "销量" });
  engine.executeRegisteredTool = async () => {
    store.connectors.updateEndpointIdentity(endpoint.id, { externalAppId: "changed" });
    return { output: "文件正文" };
  };
  await engine.handleWatcherNewFile({ watcher, filePath: join(dir, "test.csv"), fileName: "test.csv", relativePath: "test.csv", size: 20 });
  await settle();
  const items = engine.handle("automation_tasks_list", { ruleId: watcher.id, ruleKind: "watcher" });
  assert.equal(items[0].automationDelivery.canRetry, false);
  assert.equal(sent.length, 0);
});

test("a provider watcher using the shared push path records a receipt and rechecks its current rule", async t => {
  const { replacePluginExtension } = await import("./plugins/plugin-extensions.ts");
  const { store, engine, binding, endpoint, get, retry, sent } = fixture(t);
  const watcher = store.background.createGitHubWatcher({
    title: "测试监听",
    endpointId: endpoint.id,
    repo: "acme/demo",
    notifyConnectorBindingId: binding.id,
  }, Date.now());
  t.after(() => replacePluginExtension("fixture-watcher-plugin"));
  replacePluginExtension("fixture-watcher-plugin", {
    slug: "fixture-watcher-plugin",
    capabilitySlug: "fixture-watcher-plugin",
    manifest: {
      schemaVersion: 4,
      kind: "plugin",
      slug: "fixture-watcher-plugin",
      name: "Fixture Watcher",
      shortName: "Watcher",
      version: "1.0.0",
      category: "test",
      tagline: "test",
      riskLevel: "standard",
      runtime: { mode: "daemon", transport: "stdio", entry: "worker.mjs", permissions: [] },
      contributes: {
        backgroundRuntime: {
          syncEntity: "github_watcher",
          watcherSummaryPrefix: "ghwatch:",
          watcherSummaryHeaderTemplate: "来源更新",
        },
      },
    },
    platforms: [],
    connectorMetas: [],
  });
  const task = store.createBackgroundTask({ requestId: `ghwatch:${watcher.id}:55`, title: "提交", text: "更新" });
  store.connectors.setEndpointEnabled(endpoint.id, false);
  engine.handleAutomationTaskFinished(task.id, "completed", "原通知");
  store.connectors.setEndpointEnabled(endpoint.id, true);
  const before = get(task.id);
  assert.equal(before.canRetry, true);
  replacePluginExtension("fixture-watcher-plugin");
  assert.throws(() => retry(before), /变更/);
  assert.equal(sent.length, 0);
});

test("if receipt persistence is unavailable, a pure task still finishes and identical input remains actionable", async t => {
  const { store, rule, sent, execute } = pipeline(t);
  store.db.exec("CREATE TRIGGER delivery_error BEFORE INSERT ON automation_deliveries BEGIN SELECT RAISE(FAIL, 'disk'); END");
  const task = await execute({ changeKey: "unit", summary: "原报告" });
  assert.equal(task.status, "completed");
  assert.equal(store.background.schedule(rule.id).lastToolOutputHash, undefined);
  assert.equal(sent.length, 0);
  store.db.exec("DROP TRIGGER delivery_error");
  await execute({ changeKey: "unit", summary: "原报告" });
  assert.equal(sent.length, 1);
});
