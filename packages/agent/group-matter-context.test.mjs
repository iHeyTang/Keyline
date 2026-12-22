import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

async function setup(t, { desktop, origin = "chat-one", usage = 120_000 } = {}) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-group-matter-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const provider = store.workspace.upsertProvider({
    id: "rt:test", name: "Codex", preset: "codex", kind: "cli_process", command: process.execPath, available: true,
  });
  const org = store.workspace.upsertOrganization({ name: "示例空间" });
  const agent = store.workspace.upsertAgent({
    name: "伙伴", orgId: org.id, runtimeProviderId: provider.id, workspacePolicy: "shared",
  });
  const platform = "ext:matter-context";
  engine.connectors.registerPlugin({ platform, capabilities: { outbound: { canReply: true } } });
  const { endpoint } = store.connectors.upsertPartnerConnector({
    platform, agentId: agent.id, label: "测试连接", modes: ["interactive"], externalAppId: "app-one",
    scope: { groupPolicy: "mention_only", typingReaction: false },
  });
  await engine.connectors.registerDiscoveredChat(endpoint.id, {
    externalChatId: "chat-one", sourceKind: "group", title: "讨论群",
  });
  const { channelId } = store.connectors.findChannelLinkByExternal(endpoint.id, "chat-one", "");
  const source = store.begin({
    requestId: desktop ? "local" : "ext:group", text: "安排检查", channelId, agentId: agent.id,
    externalOrigin: { platform, sourceKind: "group", externalChatId: origin },
  }, "安排检查");
  store.finish(source.id, "completed");
  store.workspace.upsertSession({
    channelId, agentId: agent.id, runtimeProviderId: provider.id, externalSessionId: "foreground", cwd: dir,
  });
  const root = store.createBackgroundTask({
    orgId: org.id, title: "检查", text: "核实报告，保留原件。", channelId, requestId: "original",
    sourceRunId: source.id, taskKind: "matter", ownerAgentId: agent.id, assigneeAgentId: agent.id, workspaceMode: "shared",
  });
  const session = () => store.workspace.getActiveSession(channelId, agent.id, root.id)?.externalSessionId;
  const foreground = () => store.workspace.getActiveSession(channelId, agent.id)?.externalSessionId;
  engine.mcp.issueToken = async () => undefined;
  let fail = false;
  const calls = [];
  engine.adapterFor = () => ({
    async run(launch, emit) {
      if (!launch.taskId) return emit({ type: "completed", finalText: "已核对" });
      calls.push(launch);
      emit({ type: "session_bound", externalSessionId: launch.resumeSessionId ?? "task-" + calls.length });
      emit({ type: "usage", usage: { inputTokens: 1_000_000, outputTokens: 123 } });
      if (usage) launch.onContextUsage?.({ inputTokens: usage });
      if (fail) emit({ type: "failed", error: "模拟失败", recoverable: false });
      else emit({ type: "completed", finalText: "完成检查第" + calls.length + "轮。" });
    },
  });
  async function run(instruction, shouldFail = false, interruptedSession) {
    fail = shouldFail;
    const before = calls.length;
    if (instruction) {
      engine.orchestrator.enqueueMatterInstruction(root.id, instruction, [], { deliveryMode: "queue", deferTick: true });
      if (interruptedSession) {
        const mail = store.workspace.recentMatterInstructions(root.id)[0];
        engine.pendingResumeBriefByTaskId.set(mail.metadata.followupTaskId, {
          runId: "interrupted", interruptedAt: Date.now(), reason: "abnormal_exit",
          completedTools: [], interruptedTools: [], expiredApprovals: [], lastPartialText: "工作区已检查",
          externalSessionId: interruptedSession,
        });
      }
    }
    engine.tickBackground();
    const end = Date.now() + 8_000;
    while (Date.now() < end && (engine.backgroundRuns.size || engine.orchestrator.selectRunnableTasks().length)) await delay(10);
    assert.equal(calls.length, before + 1);
    return calls.at(-1);
  }
  await run();
  store.patchMatterWorkingLedger(root.id, { upsertItems: [{ id: "item-1", title: "核实报告", status: "in_progress" }] }, { source: "user" });
  assert.equal(session(), "task-1");
  return { store, root, engine, session, foreground, run };
}

test("verified owner follow-ups use a compact resume, then roll over once with the full brief and prior constraints", async t => {
  const f = await setup(t);
  const second = await f.run("先核对表格，不修改。");
  assert.equal(second.resumeSessionId, "task-1");
  assert.ok(second.resumedPrompt?.includes("先核对表格，不修改。"));
  assert.ok(!second.resumedPrompt.includes(f.root.text));
  assert.ok(!second.resumedPrompt.includes("完成检查第1轮"));
  assert.ok(second.prompt.includes(f.root.text));
  assert.equal(f.store.background.task(second.taskId).text, second.prompt);
  assert.equal((await f.run("补看第三行。")).resumeSessionId, "task-1");
  const fourth = await f.run("汇总。");
  assert.equal(fourth.resumeSessionId, undefined);
  assert.equal(fourth.resumedPrompt, undefined);
  assert.match(fourth.prompt, /核实报告，保留原件。/);
  assert.match(fourth.prompt, /完成检查第3轮/);
  assert.match(fourth.turnContext, /当前任务概览/);
  assert.match(fourth.turnContext, /先核对表格，不修改。.*补看第三行。/);
  assert.equal(f.session(), "task-4");
  assert.equal(f.foreground(), "foreground");
  for (const body of ["补查第一行", "补查第二行", "继续核实", "完结"]) {
    const next = await f.run(body);
    assert.equal(next.resumeSessionId, "task-4");
    assert.ok(next.resumedPrompt.includes(f.root.text));
  }
});

test("failure during a switch leaves the matter session and the foreground intact", async t => {
  const f = await setup(t);
  await f.run("核实 A");
  await f.run("核实 B");
  const failed = await f.run("核实 C", true);
  assert.equal(failed.resumeSessionId, undefined);
  assert.equal(f.session(), "task-1");
  assert.equal(f.foreground(), "foreground");
});

test("an active asynchronous job defers switching without dropping the latest instruction", async t => {
  const f = await setup(t);
  await f.run("核实 A");
  await f.run("核实 B");
  f.engine.asyncCommands.listActiveSummaries = () => [{ jobId: "busy", label: "检查" }];
  const next = await f.run("核实 C");
  assert.equal(next.resumeSessionId, "task-1");
  assert.ok(next.resumedPrompt.includes("核实 C"));
});

for (const options of [{ desktop: true }, { origin: "another-chat" }]) {
  test("unproven group origin retains full requests " + JSON.stringify(options), async t => {
    const f = await setup(t, options);
    const next = await f.run("核实");
    assert.equal(next.resumeSessionId, "task-1");
    assert.equal(next.resumedPrompt, undefined);
    assert.ok(next.prompt.includes(f.root.text));
  });
}

test("a failed switch cannot impersonate the interrupted session on retry", async t => {
  const f = await setup(t);
  const resumed = await f.run("恢复原有检查", false, "interrupted-session");
  assert.equal(resumed.resumeSessionId, undefined);
  assert.equal(resumed.resumedPrompt, undefined);
  assert.match(resumed.turnContext, /新会话断点恢复摘要/);
  assert.match(resumed.turnContext, /工作区已检查/);
  assert.ok(resumed.prompt.includes(f.root.text));
});

for (const field of ["reinject", "provider"]) {
  test("a history boundary prevents shortening and switching for " + field, async t => {
    const f = await setup(t);
    const task = await f.run("保留限制 A");
    const run = f.store.background.task(task.taskId).runId;
    if (field === "reinject") f.store.db.prepare("UPDATE runs SET reinject=0 WHERE id=?").run(run);
    else f.store.db.prepare("DELETE FROM usage_ledger WHERE run_id=?").run(run);
    const next = await f.run("再看 B");
    assert.equal(next.resumedPrompt, undefined);
    const after = await f.run("继续 C");
    assert.equal(after.resumeSessionId, "task-1");
    assert.ok(after.resumedPrompt.includes(f.root.text));
  });
}

test("live steering defers switching even when status updates fill the mailbox", async t => {
  const f = await setup(t);
  await f.run("核实 A");
  await f.run("核实 B");
  const mail = f.store.workspace.recentMatterInstructions(f.root.id)[0];
  const { channelId, rootTaskId, toAgentId } = mail;
  const send = (kind, body) => f.store.workspace.sendMail({
    channelId, taskId: rootTaskId, rootTaskId, toAgentId, kind, subject: "任务进展", body,
  });
  send("boss_instruction", "插话，不要修改");
  for (let n = 0; n < 45; n++) send("status", "进度 " + n);
  const next = await f.run("核实 C");
  assert.equal(next.resumeSessionId, "task-1");
  assert.ok(next.resumedPrompt.includes("核实 C"));
});

test("unreplayable earlier instructions defer rotation", async t => {
  const f = await setup(t);
  await f.run("核实 A，密码：测试占位符");
  await f.run("核实 B");
  const next = await f.run("核实 C");
  assert.equal(next.resumeSessionId, "task-1");
  assert.doesNotMatch(next.turnContext, /测试占位符/);
});

test("a stopped turn keeps its restriction but not its draft or permission", async t => {
  const f = await setup(t);
  const second = await f.run("不要更改原件。");
  const run = f.store.background.task(second.taskId).runId;
  f.store.db.prepare("UPDATE runs SET status='stopped' WHERE id=?").run(run);
  f.store.db.prepare("UPDATE background_tasks SET status='stopped' WHERE id=?").run(second.taskId);
  await f.run("检查一");
  const fourth = await f.run("检查二");
  assert.equal(fourth.resumeSessionId, "task-1");
  const next = await f.run("核对汇总");
  assert.equal(next.resumeSessionId, undefined);
  assert.match(next.turnContext, /不要更改原件。","stopped":true/);
  assert.doesNotMatch(next.turnContext + next.prompt, /完成检查第2轮/);
});

test("large cumulative billing does not trigger a switch without single-request occupancy", async t => {
  const f = await setup(t, { usage: 0 });
  for (const body of ["核对", "补充", "核查", "汇总"]) {
    assert.equal((await f.run(body)).resumeSessionId, "task-1");
  }
});
