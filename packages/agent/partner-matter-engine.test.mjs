import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import { SYSTEM_ASSISTANT_SETTING_KEY } from "./system-assistant.ts";

const brief = "用keyline自带的ai作为引擎吧，一个单独用来处理简单任务的智能体，名字的话你想想起一个有趣的名字";
const question = "它适合处理哪些事？";
const plain = "可以整理待办、提炼要点和改写短消息。";
const rename = "名字改成豆丁，其他不动";
const card = data => ["```keyline-card", JSON.stringify({ type: "partner_creation", ...data }), "```"].join("\n");
const proposal = name => card({
  name, roleTitle: "日常小助手", description: "整理简单待办、提炼日常消息。",
  systemPrompt: "你是" + name + "，独立处理简单小任务，按要求精简回复。", skillIds: [],
});
const answers = ["请核对伙伴设定。\n\n" + proposal("闪豆") + "\n\n确认后保存。", plain, "已调整名字。\n\n" + proposal("豆丁")];
const usage = { model: "test-model", inputTokens: 172, cachedInputTokens: 150, cacheWriteTokens: 0, outputTokens: 94 };

async function finished(store, id) {
  for (let i = 0; i < 500; i++) {
    const task = store.background.task(id);
    if (task.status !== "running" && task.status !== "queued") {
      assert.equal(task.status, "completed", task.error);
      return store.backgroundDetail(id).task;
    }
    await delay(10);
  }
  assert.fail("Timed out waiting for " + store.background.task(id).status + " task " + id);
}

test("ordinary matter dispatches the screenshot request and followups through the real owner; only explicit confirmation saves", async t => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-matter-engine-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const orgId = store.workspace.upsertOrganization({ name: "任务测试" }).id;
  store.workspace.setActiveOrganizationId(orgId);
  store.workspace.setWorkspaceSettingJson(SYSTEM_ASSISTANT_SETTING_KEY, { autoGenerateTitle: false, autoCurateOverview: false });
  const cli = { id: "rt:owner-runtime", name: "Codex", preset: "codex", kind: "cli_process", command: process.execPath };
  store.workspace.upsertProvider({ ...cli, available: true });
  const owner = store.workspace.upsertAgent({ name: "原负责人", runtimeProviderId: cli.id, orgId });
  const launches = [];
  const adminGrants = [];
  const queued = [];
  const start = store.background.start.bind(store.background);
  t.mock.method(store.background, "start", (id, ...args) => {
    queued.push(store.background.task(id));
    return start(id, ...args);
  });
  const quick = [];
  engine.completeQuickExternalTextDetailed = async (...args) => { quick.push(args); return { text: null }; };
  engine.keylineAI.quota = async () => ({
    windows: [{ status: "ok" }],
    modelCatalog: { providerId: KEYLINE_RUNTIME_ID, source: "builtin_catalog",
      configuredDefault: "sample", models: [{ id: "sample", displayName: "Sample" }] },
  });
  engine.adapterFor = () => ({
    async run(launch, emit) {
      const answer = answers[launches.length];
      launches.push(launch);
      const grant = launch.mcpEndpoint && engine.mcp.grants.get(launch.mcpEndpoint.token);
      adminGrants.push(Boolean(grant?.agent.mcpPolicy.partnerAdmin));
      emit({ type: "text_delta", text: answer });
      emit({ type: "usage", usage });
      emit({ type: "completed", finalText: answer });
    },
  });

  const { task: root } = await engine.handle("matter_create", { text: brief, replyFormat: "partner_creation", orgId });
  assert.equal(root.text, brief);
  assert.equal(queued[0].id, root.id);
  assert.equal(queued[0].status, "queued");
  assert.equal(root.ownerAgentId, owner.id);
  assert.equal(root.assigneeAgentId, owner.id);
  assert.equal(root.partnerCreation, undefined);
  const delegate = store.workspace.listMail({ taskId: root.id }).find(mail => mail.kind === "delegate");
  assert.equal(delegate.toAgentId, owner.id);
  assert.equal(delegate.metadata.replyFormat, "partner_creation");
  const result = await finished(store, root.id);
  assert.equal(launches[0].prompt, brief);
  assert.match(launches[0].turnContext, /keyline-card/);
  const first = result.partnerCreation;
  assert.equal(first?.phase, "draft", result.result?.text);
  assert.equal(first.replyRunId, result.runId);
  assert.equal(first.generatorName, cli.name);
  assert.equal(first.runtimeProviderId, KEYLINE_RUNTIME_ID);
  assert.equal(first.model, undefined);
  assert.equal(first.draft.name, "闪豆");
  assert.equal(first.draft.workspacePolicy, "isolated_dir");
  assert.equal(result.result.text, "请核对伙伴设定。\n\n" + card({ taskId: root.id, runId: result.runId }) + "\n\n确认后保存。");
  assert.equal(store.workspace.listAgents(false, orgId).length, 1);

  async function follow(instruction) {
    await engine.handle("matter_instruct", { taskId: root.id, instruction });
    const next = store.background.listFollowupsForMatter(root.id).at(-1);
    assert.equal(next.assigneeAgentId, owner.id);
    return finished(store, next.id);
  }
  const ordinary = await follow(question);
  assert.equal(ordinary.result.text, plain);
  assert.deepEqual(store.background.task(root.id).partnerCreation, first);

  const revised = await follow(rename);
  assert.equal(revised.result.text, "已调整名字。\n\n" + card({ taskId: root.id, runId: revised.runId }));
  const before = engine.handle("matter_xray", { taskId: root.id });
  const updated = before.matter.task.partnerCreation;
  assert.equal(updated.revision, first.revision + 1);
  assert.equal(updated.replyRunId, revised.runId);
  assert.equal(updated.draft.name, "豆丁");
  assert.equal(updated.runtimeProviderId, KEYLINE_RUNTIME_ID);
  assert.deepEqual(adminGrants, [false, false, false]);
  assert.equal(store.workspace.listAgents(false, orgId).length, 1);
  assert.deepEqual(before.timeline.filter(item => item.subKind === "boss_instruction").map(item => item.body), [question, rename]);

  const receipt = await engine.handle("partner_creation_action", { taskId: root.id, revision: updated.revision, action: "confirm" });
  assert.equal(receipt.task.partnerCreation.phase, "saved", receipt.task.partnerCreation.issue);
  const created = store.workspace.getAgent(receipt.task.partnerCreation.savedAgentId);
  assert.equal(created.name, "豆丁");
  assert.equal(created.runtimeProviderId, KEYLINE_RUNTIME_ID);
  assert.equal(created.runtimeOverride?.model, undefined);
  assert.equal(created.workspacePolicy, "isolated_dir");
  assert.match(created.systemPrompt, /豆丁/);
  assert.doesNotMatch(created.systemPrompt, /闪豆/);
  assert.equal(store.workspace.listAgents(false, orgId).length, 2);

  const after = engine.handle("matter_xray", { taskId: root.id });
  assert.equal(after.matter.ownerAgentId, owner.id);
  assert.equal(after.matter.task.assigneeAgentId, owner.id);
  assert.equal(after.matter.task.runId, result.runId);
  assert.deepEqual(after.matter.task.result, result.result);
  assert.equal(after.matter.task.finishedAt, before.matter.task.finishedAt);
  assert.equal(after.matter.disposition, before.matter.disposition);
  assert.deepEqual(after.runsByTask, before.runsByTask);
  const turns = [result, ordinary, revised];
  assert.deepEqual(queued.map(item => item.id), turns.map(task => task.id));
  assert.ok(queued.every(task => task.status === "queued"));
  assert.deepEqual(launches.map(item => item.runId), turns.map(task => task.runId));
  for (const [index, turn] of turns.entries()) {
    const run = after.runsByTask[turn.id];
    assert.equal(run.agentId, owner.id);
    assert.equal(run.runtimeProviderId, cli.id);
    assert.equal(launches[index].agent.id, owner.id);
    assert.equal(launches[index].provider.id, cli.id);
    assert.equal(run.usage.inputTokens, usage.inputTokens);
    assert.equal(run.usage.outputTokens, usage.outputTokens);
    const ledger = store.db.prepare("SELECT * FROM usage_ledger WHERE run_id = ?").get(turn.runId);
    assert.equal(ledger.root_task_id, root.id);
    assert.equal(ledger.agent_id, owner.id);
    assert.equal(ledger.input_tokens, usage.inputTokens);
    assert.equal(ledger.cached_input_tokens, usage.cachedInputTokens);
    assert.equal(ledger.cache_write_tokens, usage.cacheWriteTokens);
    assert.equal(ledger.output_tokens, usage.outputTokens);
  }
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 3);
  assert.equal(store.snapshot(undefined, root.channelId).messages.length, 0);
  assert.equal(quick.length, 0);
});
