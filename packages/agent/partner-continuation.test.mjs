import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";

const brief = "用keyline自带的ai作为引擎吧，一个单独用来处理简单任务的智能体，名字的话你想想起一个有趣的名字";

function setup(t, scenario = "saved") {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-continuation-"));
  const store = new AgentStore(dir);
  const orgId = store.workspace.upsertOrganization({ name: "伙伴接续" }).id;
  store.workspace.setActiveOrganizationId(orgId);
  const old = store.workspace.upsertAgent({ name: "原伙伴", orgId });
  const channelId = scenario === "standalone" ? undefined : store.workspace.ensureAgentDirectChannel(old).id;
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => ({ needsConnection: false });
  t.after(() => { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

  const { task } = store.startPartnerCreation({
    requestId: "create-partner", orgId, channelId, title: "创建伙伴", text: brief,
  }, { phase: "draft", revision: 1, startedAt: Date.now(), isFirstPartner: false, draft: { name: "闪豆" } });
  const partner = store.workspace.upsertAgent({
    name: "闪豆", runtimeProviderId: KEYLINE_RUNTIME_ID,
    orgId: scenario === "foreign" ? store.workspace.upsertOrganization({ name: "其他组织" }).id : orgId,
  });
  if (scenario === "archived") store.workspace.setAgentArchived(partner.id, true);
  const saved = store.transitionPartnerCreation(task.id, 1, current => ({
    ...current, phase: scenario === "cancelled" ? "cancelled" : "saved", finishedAt: Date.now(),
    savedAgentId: scenario === "missing" ? "missing-partner" : partner.id,
  }));
  return { store, engine, partner, old, saved };
}

for (const legacy of [false, true]) {
  test("saved partner waits for the user's message in the original thread" + (legacy ? " (legacy receipt)" : ""), async t => {
    const { store, engine, partner, saved, old } = setup(t);
    const taskId = saved.id;
    assert.equal(store.db.prepare("SELECT owner_agent_id AS owner FROM background_tasks WHERE id = ?").get(taskId).owner, partner.id);
    if (legacy) store.db.prepare("UPDATE background_tasks SET owner_agent_id = 'system:partner-creation' WHERE id = ?").run(taskId);
    assert.equal(store.background.task(taskId).ownerAgentId, partner.id);
    assert.equal(store.nextBackgroundTask(), undefined);
    assert.throws(() => engine.handle("background_retry", { taskId }));
    assert.throws(() => engine.handleMatterInstruct(taskId, "自动唤醒"));
    assert.throws(() => engine.orchestrator.instructMatter(taskId, "自动恢复"));
    assert.equal(store.nextBackgroundTask(), undefined);
    const reopened = engine.handle("matter_set_disposition", { taskId, disposition: "in_progress" });
    assert.equal(reopened.task.disposition, "in_progress");
    assert.equal(reopened.task.finishedAt, saved.finishedAt);
    assert.equal(store.nextBackgroundTask(), undefined);
    assert.throws(() => engine.handle("matter_set_disposition", {
      taskId, disposition: "waiting", waitingMeta: { onWakeAction: "auto_resume", wakeAt: Date.now() },
    }), /第一条消息/);
    if (!legacy) engine.handle("matter_set_disposition", { taskId, disposition: "closed" });
    const instruction = "帮我将牛奶和水果整理成购物清单";
    const xray = await engine.handle("matter_instruct", { taskId, instruction, assigneeAgentId: old.id });
    assert.equal(xray.matter.task.id, taskId);
    assert.equal(xray.matter.task.text, brief);
    assert.equal(xray.matter.task.finishedAt, saved.finishedAt);
    assert.deepEqual(xray.matter.task.partnerCreation, saved.partnerCreation);
    assert.equal(xray.matter.task.disposition, "in_progress");
    assert.equal(xray.matter.task.matterPhase, "running");
    const turns = store.background.listFollowupsForMatter(taskId);
    assert.equal(turns.length, 1);
    const [followup] = turns;
    assert.equal(followup.status, "queued");
    assert.equal(followup.assigneeAgentId, partner.id);
    assert.equal(store.workspace.getAgent(followup.assigneeAgentId).runtimeProviderId, KEYLINE_RUNTIME_ID);
    assert.equal(followup.channelId, saved.channelId);
    assert.equal(followup.parentTaskId, taskId);
    assert.ok(followup.text.includes(instruction));
    assert.ok(!followup.text.includes(brief));
    assert.ok(!followup.text.includes(saved.title));
    assert.ok(!JSON.stringify(engine.buildOverviewCuratorInputs(taskId, { fullHistory: true }).context).includes(brief));
    engine.handle("matter_stop_turn", { taskId });
    assert.equal(store.background.task(followup.id).status, "stopped");
    await engine.handle("matter_instruct", { taskId, instruction: "再加一包酸奶" });
    assert.equal(store.background.listFollowupsForMatter(taskId).at(-1).assigneeAgentId, partner.id);
    assert.deepEqual(store.background.task(taskId).partnerCreation, saved.partnerCreation);
    assert.equal(store.background.task(taskId).finishedAt, saved.finishedAt);
    assert.equal(store.workspace.listAgents(false, saved.orgId).length, 2);
    assert.throws(() => engine.handle("background_retry", { taskId }));
  });
}

for (const scenario of ["missing", "foreign", "archived", "cancelled"]) {
  test("cannot dispatch or substitute an agent for " + scenario + " partner", t => {
    const { engine, store, saved } = setup(t, scenario);
    assert.throws(() => engine.handle("matter_instruct", { taskId: saved.id, instruction: "请继续" }), /伙伴/);
    assert.equal(store.nextBackgroundTask(), undefined);
    assert.deepEqual(store.background.task(saved.id).partnerCreation, saved.partnerCreation);
  });
}

test("standard scheduler keeps the standalone turn queued until its partner runtime is ready", async t => {
  const { engine, store, partner, saved } = setup(t, "standalone");
  const attempts = [];
  const runs = [];
  let ready = false;
  engine.resolveExternalProviderChain = agent => {
    attempts.push([agent.id, agent.runtimeProviderId]);
    if (!ready) throw new Error("runtime unavailable");
    return { chain: [{ id: agent.runtimeProviderId }] };
  };
  engine.startExternalRun = (request, agent, provider, taskId) => runs.push({ request, agent, provider, taskId });
  engine.lastAutoSnapshotCheckAt = Date.now();
  delete engine.tickBackground;
  engine.handle("matter_set_disposition", { taskId: saved.id, disposition: "in_progress" });
  assert.deepEqual(attempts, []);
  await engine.handle("matter_instruct", { taskId: saved.id, instruction: "整理购物清单" });
  assert.deepEqual(attempts, [[partner.id, KEYLINE_RUNTIME_ID]]);
  assert.equal(runs.length, 0);
  const queued = store.background.listFollowupsForMatter(saved.id)[0];
  assert.equal(queued.status, "queued");
  ready = true;
  engine.tickBackground();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].taskId, queued.id);
  assert.equal(runs[0].agent.id, partner.id);
  assert.equal(runs[0].provider.id, KEYLINE_RUNTIME_ID);
  assert.ok(!runs[0].request.text.includes(brief));
  assert.equal(store.background.task(saved.id).finishedAt, saved.finishedAt);
});
