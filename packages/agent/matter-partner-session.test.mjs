import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { computeMatterRelayWaveState, extractMatterRelayInfoFromMail, findPendingRelayReturn, findRelayUserInstruction, usesTemporaryMatterSession } from "./matter-relay.ts";

test("A check keeps the originating instruction through handoffs, even when a later change is queued", () => {
  const mails = [
    { kind: "boss_instruction", body: "只检查，不改原件", metadata: { fanoutTaskIds: ["task1", "task2"] } },
    { kind: "handoff", metadata: { matterRelay: true, sourceTaskId: "task2", wokenTaskId: "task3" } },
    { kind: "boss_instruction", body: "修改第二份", metadata: { followupTaskId: "task4" } },
    { kind: "review_request", metadata: { matterRelay: true, sourceTaskId: "task3", wokenTaskId: "task5" } },
  ];
  assert.equal(findRelayUserInstruction(mails, "task5"), "只检查，不改原件");
  assert.equal(findRelayUserInstruction(mails, "task4"), "修改第二份");
  assert.equal(findRelayUserInstruction(mails, "unknown"), undefined);
  mails[1].metadata.sourceTaskId = "task5";
  assert.equal(findRelayUserInstruction(mails, "task5"), undefined);
});

test("Explicit session mode takes precedence over legacy review flags", () => {
  const read = (metadata) => extractMatterRelayInfoFromMail({
    kind: "review_request", metadata: { matterRelay: true, ...metadata },
  }).contextMode;
  assert.equal(read({}), "clean");
  assert.equal(read({ freshContext: false }), "continue");
  assert.equal(read({ contextMode: "continue", freshContext: true }), "continue");
  assert.equal(read({ contextMode: "clean", freshContext: false }), "clean");
});

test("Only one-off checks and explicit fresh handoffs bypass the partner's normal session", () => {
  for (const id of ["boss-review:t:1", "independent-review:t:1", "review:t:round:3", "relay:review:fresh:1"]) {
    assert.equal(usesTemporaryMatterSession("review", id), true, id);
  }
  assert.equal(usesTemporaryMatterSession("review", "relay:review:1"), false);
  assert.equal(usesTemporaryMatterSession("subtask", "relay:collaborate:fresh:1"), true);
  assert.equal(usesTemporaryMatterSession("subtask", "fanout:1:clean:agent:b"), false);
  assert.equal(usesTemporaryMatterSession("subtask", "fanout:1:continue:agent:b"), false);
  assert.equal(usesTemporaryMatterSession("subtask", "fanout:1:fresh:agent:b"), true);
  assert.equal(usesTemporaryMatterSession("followup", "boss-instruct:t:1"), false);
});

function simulatedPartners(t, onTurn) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-session-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.mcp.issueToken = async () => undefined;
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const calls = [];
  engine.cliAdapter = {
    dispose() {},
    async run(launch, emit) {
      const id = "fake-session-" + calls.length;
      // Exclude auxiliary model calls such as background overview updates.
      if (launch.taskId) calls.push({ agentId: launch.agent.id, id, resume: launch.resumeSessionId, taskId: launch.taskId });
      emit({ type: "session_bound", externalSessionId: id });
      const reply = launch.taskId && onTurn?.(launch);
      emit({ type: "completed", finalText: reply || "已按本次要求检查。" });
    },
  };
  const provider = store.workspace.upsertProvider({
    id: "rt:test-partner", name: "Test Partner", kind: "cli_process", preset: "codex",
    command: process.execPath, args: [], available: true, enabled: true, config: { model: "fake-1" },
  });
  const org = engine.handle("organization_upsert", { name: "报价组", mission: "准备报价" });
  const [lead, finance, ops, editor] = ["报价伙伴", "财务伙伴", "运营伙伴", "编辑伙伴"].map((name, i) =>
    engine.handle("agent_upsert", {
      orgId: org.id, id: "agent:session-" + i, name, description: name,
      runtimeProviderId: provider.id, workspacePolicy: "shared",
    })
  );
  const create = (title) => engine.handle("matter_create", {
    orgId: org.id, title, text: "汇总销售数据", ownerAgentId: lead.id,
  }).task;
  const root = create("一店报价");
  const session = (agent, task = root) => store.workspace.getActiveSession(task.channelId, agent.id, task.id)?.externalSessionId;
  const latest = (agent) => calls.findLast(c => c.agentId === agent.id);
  async function waitForTurns() {
    const deadline = Date.now() + 15_000;
    do {
      await delay(15);
      if (!engine.backgroundRuns.size && !engine.orchestrator.selectRunnableTasks().length) return;
    } while (Date.now() < deadline);
    assert.fail("Task did not settle");
  }
  async function tell(instruction, task = root) {
    const before = calls.length;
    engine.handle("matter_instruct", { taskId: task.id, instruction });
    await waitForTurns();
    assert.ok(calls.length > before, instruction);
  }
  async function handoff(options) {
    const result = engine.orchestrator.dispatchMatterHandoff({
      channelId: root.channelId, rootTaskId: root.id, sourceTaskId: root.id,
      fromAgentId: lead.id, toAgentId: finance.id, subject: "核对", summary: "检查金额",
      intent: "review", ...options, deferTick: true,
    });
    engine.tickBackground();
    await waitForTurns();
    assert.equal(calls.find(c => c.taskId === result.wokenTaskId)?.agentId, options.toAgentId ?? finance.id);
    return result;
  }
  return { store, engine, calls, lead, finance, ops, editor, root, session, latest, create, waitForTurns, tell, handoff };
}

test("Real dispatch to a simulated runtime keeps each partner's own session through fanout, review and follow-up", async (t) => {
  const { store, calls, lead, finance, ops, editor, root, session, latest, create, waitForTurns, tell, handoff } = simulatedPartners(t);
  await waitForTurns();
  assert.equal(store.background.task(root.id).status, "completed", store.background.task(root.id).error);
  await tell("@财务伙伴 @运营伙伴 请分别核对");
  const firstFinance = latest(finance);
  const firstOps = latest(ops);
  assert.ok(firstFinance && firstOps);
  assert.notEqual(firstFinance.id, firstOps.id);
  for (const partner of [finance, ops]) {
    assert.equal(latest(partner).resume, undefined);
    assert.equal(session(partner), latest(partner).id);
  }

  await tell("@财务伙伴 继续检查第二项");
  assert.equal(latest(finance).resume, firstFinance.id);
  assert.equal(session(ops), firstOps.id);
  const firstReview = await handoff({ toAgentId: editor.id, sourceTaskId: latest(finance).taskId });
  assert.match(store.background.task(firstReview.wokenTaskId).text, /本轮用户要求\n@财务伙伴 继续检查第二项/);
  assert.equal(latest(editor).resume, undefined);
  assert.equal(session(editor), latest(editor).id);
  const initialEditorSession = session(editor);
  await tell("@编辑伙伴 继续核对");
  assert.equal(latest(editor).resume, initialEditorSession);
  for (const options of [{}, { contextMode: "continue" }]) {
    const before = session(finance);
    assert.ok(before);
    const result = await handoff(options);
    assert.equal(result.contextMode, "continue");
    assert.equal(latest(finance).resume, before);
    assert.equal(session(finance), latest(finance).id);
  }
  const regular = session(finance);
  const isolated = await handoff({ contextMode: "clean" });
  assert.equal(isolated.mail.metadata.independentReview, true);
  assert.equal(latest(finance).resume, undefined);
  assert.equal(session(finance), regular);
  const isolatedId = latest(finance).id;
  await tell("/review @财务伙伴 独立核对");
  assert.notEqual(latest(finance).id, isolatedId);
  assert.equal(latest(finance).resume, undefined);
  assert.equal(session(finance), regular);

  const count = calls.length;
  await tell("[指令 /review：请调用 independent_verify]\n\n@财务伙伴 @运营伙伴 核实金额");
  assert.deepEqual(calls.slice(count).map(c => c.agentId).sort(), [lead.id, finance.id, ops.id].sort());
  for (const c of calls.slice(count)) {
    const prompt = store.background.task(c.taskId).text;
    assert.doesNotMatch(prompt, /independent_verify/);
    assert.match(prompt, /核实金额/);
    if (c.agentId !== lead.id) assert.equal(c.resume, undefined);
  }
  assert.equal(session(finance), regular);
  assert.equal(session(ops), firstOps.id);

  await tell("@财务伙伴 @运营伙伴 继续之前的讨论");
  assert.equal(latest(finance).resume, regular);
  assert.equal(latest(ops).resume, firstOps.id);
  const original = session(finance);
  const other = create("二店报价");
  await waitForTurns();
  await tell("@财务伙伴 核对本店报价", other);
  assert.equal(latest(finance).resume, undefined);
  assert.equal(session(finance, other), latest(finance).id);
  assert.equal(session(finance), original);
});

test("A watch in a long conversation automatically starts the caller again in its own session", async (t) => {
  let watch;
  const launches = [];
  const { engine, store, root, lead, ops, waitForTurns, tell, handoff, session } = simulatedPartners(t, launch => {
    launches.push(launch);
    if (launch.agent.id !== ops.id) return;
    if (watch) return "两店数据均已确认。";
    watch = engine.asyncWakeups.create({
      kind: "webhook_signal", label: "确认数据", wakePrompt: "核验数据", config: {},
      channelId: root.channelId, agentId: ops.id, rootTaskId: root.id, taskId: launch.taskId,
      createdByRunId: launch.runId,
    });
    return "已挂载监听。";
  });
  await waitForTurns();
  store.transaction(() => {
    for (let i = 0; i < 225; i++) {
      store.workspace.sendMail({
        channelId: root.channelId, rootTaskId: root.id, taskId: root.id,
        kind: "boss_instruction", subject: "历史指令", body: "旧要求 " + i,
      });
    }
  });
  await tell("核验两店数据后再报价");
  const leadSession = session(lead);
  const before = launches.length;
  const other = engine.asyncWakeups.create({
    kind: "webhook_signal", label: "其他待办", wakePrompt: "复查库存", config: {},
    channelId: root.channelId, agentId: lead.id, taskId: root.id, rootTaskId: root.id,
  });
  const hop = await handoff({
    intent: "collaborate", sourceTaskId: launches.at(-1).taskId, toAgentId: ops.id, returnToAgentId: lead.id,
  });
  assert.ok(watch);
  assert.equal(launches.length, before + 1);
  assert.match(launches.at(-1).systemContext, /系统会自动将结果交回「报价伙伴」/);
  assert.equal(engine.asyncWakeups.signalByWatchId(watch.watchId, { ready: true }).ok, true);
  await waitForTurns();
  const turns = launches.slice(before);
  assert.deepEqual(turns.map(l => l.agent.id), [ops.id, ops.id, lead.id]);
  assert.match(turns[1].systemContext, /系统会自动将结果交回「报价伙伴」/);
  assert.doesNotMatch(turns[1].systemContext, /被用户邀请在任务/);
  assert.equal(turns[2].resumeSessionId, leadSession);
  const report = store.background.task(turns[2].taskId);
  assert.match(report.text, /本轮用户要求\n核验两店数据后再报价/);
  assert.match(report.text, /两店数据均已确认/);
  assert.equal(report.status, "completed");
  const wave = engine.orchestrator.getMatterRelayWaveState(root.id);
  assert.equal(wave.waveId, hop.mail.metadata.relayWaveId);
  assert.equal(wave.usedHops, 2);
  assert.equal(store.background.task(root.id).matterPhase, "running");
  assert.equal(engine.asyncWakeups.signalByWatchId(other.watchId, { ready: true }).ok, true);
  await waitForTurns();
  assert.equal(store.background.task(root.id).matterPhase, "completed");
  assert.equal(engine.orchestrator.getMatterRelayWaveState(root.id).usedHops, 2);
});

test("Host wakes preserve the hop limit and only the original delegate can use a pending return once", () => {
  const relay = {
    id: "handoff", kind: "handoff", createdAt: 1, toAgentId: "ops",
    metadata: { matterRelay: true, wokenTaskId: "step", returnToAgentId: "dev", relayHop: 1 },
  };
  const wake = {
    kind: "boss_instruction", createdAt: 2, toAgentId: "ops", body: "命令输出",
    metadata: { triggerKind: "async_command_completed", asyncSourceTaskId: "step", followupTaskId: "wake" },
  };
  const pending = mails => findPendingRelayReturn(mails, "wake", "ops")?.returnToAgentId;
  assert.equal(pending([relay, wake]), "dev");
  assert.equal(pending([relay, { ...wake, toAgentId: "another" }]), undefined);
  assert.equal(pending([{ ...relay, metadata: { ...relay.metadata, returnToAgentId: undefined } }, wake]), undefined);
  assert.equal(pending([relay, { kind: "boss_instruction", body: "继续", metadata: { followupTaskId: "user" } }, wake]), undefined);
  for (const metadata of [{ steeredTaskId: "step" }, { approvalId: "ok" }]) {
    assert.equal(pending([relay, { kind: "boss_instruction", metadata }, wake]), "dev");
  }
  for (const sourceTaskId of ["step", "wake"]) {
    const forwarded = { ...relay, id: "next", toAgentId: "other",
      metadata: { matterRelay: true, wokenTaskId: "next", sourceTaskId } };
    assert.equal(pending([relay, wake, forwarded]), undefined);
  }
  assert.equal(findRelayUserInstruction([relay, wake], "wake"), undefined);
  const wave = computeMatterRelayWaveState({ matter: { id: "root", createdAt: 0 }, mails: [relay, wake], maxHops: 1 });
  assert.equal(wave.remainingHops, 0);
});
