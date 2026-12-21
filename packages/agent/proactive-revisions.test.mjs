import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { handleProactiveRevision, recordManualRevision } from "./proactive-revisions.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-instruction-versions-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ws = store.workspace;
  const { id: orgId } = ws.upsertOrganization({ name: "设计事务所", activate: true });
  const { id: projectId } = ws.upsertProject({ name: "策划", orgId });
  const provider = ws.upsertProvider({ id: "rt:rehearse", name: "本机演示", kind: "cli_process", command: "test-only", available: true });
  const agent = ws.upsertAgent({
    orgId, name: "助理", description: "文案与会务", roleTitle: "文案策划", systemPrompt: "保持段落简短。",
    maxConcurrency: 4, memoryMode: "private_only", skillIds: ["skill-a"], extensionIds: ["tool-a"],
    executionSafetyMode: "readonly", monthlyBudgetUsd: 10, runtimeProviderId: provider.id,
    runtimeOverride: { model: "sample" }, avatar: { icon: "book", color: "#123456" },
  });
  const action = ws.upsertQuickAction({
    projectId, agentId: agent.id, title: "会议纪要", kind: "agent_prompt", slashSlug: "纪要",
    promptTemplate: "列出结论和待办。\n{{input}}", pinned: false, showInLauncher: false, showInContext: false,
    autoSend: false, openInWindow: true, defaultMode: "task", matchApps: ["例会"], acceptsInput: "file",
    acceptExtensions: [".txt", ".csv"], matchUrlPatterns: ["example.org"], sortOrder: 35, description: "会议规范",
  });
  const shortcut = { id: action.id, orgId, kind: "shortcut", projectId };
  const partner = { id: agent.id, orgId, kind: "partner" };
  const request = (target, args = {}, account = "local") =>
    handleProactiveRevision(engine, store, { ...target, action: "get", ...args }, account);
  const update = (target, revision, body) => request(target, { revision, body, confirmed: true, action: "apply" });
  const restore = (target, detail, index = 0) => request(target, {
    action: "restore", revision: detail.revision, versionId: detail.history[index].id, confirmed: true,
  });
  return { dir, store, ws, engine, orgId, projectId, agent, provider, action, shortcut, partner, request, update, restore };
}

test("update a project shortcut in place, restore across restarts, and undo the restore without changing routing", async t => {
  const { dir, ws, shortcut, action, projectId, request, update, restore } = fixture(t);
  const initial = await request(shortcut);
  assert.equal(initial.projectName, "策划");
  assert.equal(initial.projectId, projectId);
  assert.equal(initial.autoSend, false);
  assert.equal(initial.slashSlug, "纪要");
  assert.deepEqual(initial.history, []);
  const body = initial.body + "\n每条都要给出负责人和截止日。";
  const fresh = await update(shortcut, initial.revision, body);
  const saved = ws.findQuickActionByActionId(action.id);
  assert.deepEqual(saved, { ...action, updatedAt: saved.updatedAt, promptTemplate: body });
  assert.equal(fresh.history[0].body, initial.body);
  assert.equal(fresh.history[0].action, "apply");
  assert.equal(fresh.history.length, 1);
  const second = new AgentStore(dir);
  try {
    const read = await handleProactiveRevision({}, second, { ...shortcut, action: "get" }, "local");
    assert.deepEqual(read.history, fresh.history);
    assert.equal(read.revision, fresh.revision);
  } finally { second.close(); }

  await assert.rejects(request(shortcut, { action: "restore", revision: fresh.revision, versionId: fresh.history[0].id }), /确认/);
  await assert.rejects(request(shortcut, { action: "restore", revision: fresh.revision, versionId: "fake", confirmed: true }), /历史版本/);
  const reverted = await restore(shortcut, fresh);
  assert.equal(reverted.body, initial.body);
  assert.equal(reverted.history[0].body, body);
  assert.equal(reverted.history[0].action, "restore");
  const repeated = await restore(shortcut, reverted);
  assert.equal(repeated.body, body);
  assert.equal(ws.findQuickActionByActionId(action.id).agentId, action.agentId);
});

test("editing partner instructions preserves hidden properties, and a formerly blank role is restorable", async t => {
  const { ws, partner, agent, projectId, request, update, restore } = fixture(t);
  const old = await request({ ...partner, projectId });
  assert.equal(old.projectId, undefined);
  const next = await update(partner, old.revision, old.body + "\n标题最多十五字。");
  const saved = ws.getAgent(agent.id);
  assert.deepEqual(saved, { ...agent, updatedAt: saved.updatedAt, systemPrompt: next.body });
  assert.equal((await restore(partner, next)).body, old.body);
  const blank = ws.upsertAgent({ ...agent, systemPrompt: "" });
  const initial = await request(partner);
  assert.equal(blank.systemPrompt, "");
  const fresh = await update(partner, initial.revision, "调整后的职责。");
  assert.equal((await restore(partner, fresh)).body, "");
});

test("reject cross-project, archived, identity drift, stale hidden fields, accidental slot removal and missing confirmation", async t => {
  const { store, ws, orgId, projectId, action, shortcut, partner, agent, request, update } = fixture(t);
  const other = ws.upsertOrganization({ name: "另一组", activate: false });
  const foreign = ws.upsertAgent({ orgId: other.id, name: "外部" });
  const otherProject = ws.upsertProject({ orgId, name: "其他" });
  const old = await request(shortcut);
  const body = old.body + "\n使用表格。";
  await assert.rejects(request({ ...shortcut, orgId: other.id }), /工作区/);
  await assert.rejects(request({ ...shortcut, projectId: undefined }), /项目/);
  await assert.rejects(request({ ...shortcut, projectId: otherProject.id }), /项目/);
  await assert.rejects(request({ ...partner, id: foreign.id }), /工作区/);
  await assert.rejects(request(shortcut, { action: "apply", revision: old.revision, body }), /确认/);
  await assert.rejects(update(shortcut, old.revision, "没有材料"), /input/);
  await assert.rejects(update(shortcut, old.revision, old.body), /没有变化/);
  await assert.rejects(request(shortcut, { action: "apply", revision: old.revision, body, confirmed: true }, "different"), /变更/);
  await assert.rejects(update(shortcut, old.revision, "{{input}}" + "中".repeat(6000)), /过长/);
  store.db.prepare("UPDATE quick_actions SET pinned=1 WHERE id=?").run(action.id);
  await assert.rejects(update(shortcut, old.revision, body), /变更/);
  const fresh = await update(shortcut, (await request(shortcut)).revision, body);
  assert.deepEqual((await request(shortcut, {}, "different")).history, []);
  await assert.rejects(update(shortcut, old.revision, body + "误写"), /变更/);
  const before = await request(partner);
  store.db.prepare("UPDATE agents SET max_concurrency=2 WHERE id=?").run(agent.id);
  await assert.rejects(update(partner, before.revision, "新的职责"), /变更/);
  ws.setAgentArchived(agent.id, true);
  await assert.rejects(request(partner), /工作区/);
  await assert.rejects(update({ ...shortcut, projectId }, fresh.revision, body + "错误"), /工作区/);
});

test("an audit write failure rolls back the prompt; manual changes are deduplicated, scoped and bounded", async t => {
  const { ws, store, partner, request, update, agent } = fixture(t);
  const original = await request(partner);
  const initial = ws.setWorkspaceSettingJson.bind(ws);
  ws.setWorkspaceSettingJson = () => { throw Error("simulated storage failure"); };
  await assert.rejects(update(partner, original.revision, "拒绝落盘"), /storage failure/);
  assert.deepEqual(ws.getAgent(agent.id), agent);
  ws.setWorkspaceSettingJson = initial;
  for (let i = 0; i < 13; i++) {
    const prior = ws.getAgent(agent.id);
    store.runAtomic(() => {
      ws.upsertAgent({ ...prior, systemPrompt: "设定 " + i });
      recordManualRevision(store, "local", "partner", agent.id, prior.systemPrompt);
    });
  }
  const fresh = await request(partner);
  assert.equal(fresh.history.length, 10);
  assert.equal(fresh.history[0].action, "manual");
  assert.equal(fresh.history[0].body, "设定 11");
  recordManualRevision(store, "local", "partner", agent.id, "设定 12");
  recordManualRevision(store, "local", "partner", agent.id, "密钥=不应被保存");
  assert.deepEqual((await request(partner)).history, fresh.history);
  recordManualRevision(store, "local", "partner", agent.id, "设定 10");
  assert.equal(new Set((await request(partner)).history.map(item => item.body)).size, 10);
});

test("a trial compares the same input in two isolated read-only sessions without persisting results", async t => {
  const { engine, store, provider, partner, shortcut, request } = fixture(t);
  const sample = "本周三小陈验收海报。";
  const calls = [];
  engine.adapterFor = () => ({
    async run(request, emit) {
      calls.push(request);
      emit({ type: "completed", finalText: "模拟输出 " + calls.length });
    },
  });
  const count = table => store.db.prepare("SELECT count(*) AS n FROM " + table).get().n;
  const counts = () => [count("messages"), count("background_tasks"), count("agent_workspace_settings")];
  const initial = counts();
  const trial = async target => {
    const old = await request(target);
    const args = { action: "trial", runtimeProviderId: provider.id, revision: old.revision, body: old.body + "\n列出截止日", sample };
    return await request(target, args);
  };
  assert.deepEqual(await trial(shortcut), { before: "模拟输出 1", after: "模拟输出 2" });
  assert.deepEqual(await trial(partner), { before: "模拟输出 3", after: "模拟输出 4" });
  assert.equal(calls[0].prompt, "列出结论和待办。\n" + sample);
  assert.equal(calls[1].prompt, "列出结论和待办。\n" + sample + "\n列出截止日");
  assert.equal(calls[2].prompt, sample);
  assert.equal(calls[3].prompt, sample);
  assert.ok(!calls[2].systemContext.includes("列出截止日"));
  assert.ok(calls[3].systemContext.includes("列出截止日"));
  assert.equal(new Set(calls.map(c => c.cwd)).size, 4);
  for (const call of calls) {
    assert.equal(call.agent.executionSafetyMode, "readonly");
    assert.equal(call.agent.mcpPolicy.memoryWrite, false);
    assert.equal(call.agent.mcpPolicy.extensions, false);
    assert.equal(existsSync(call.cwd), false);
  }
  assert.deepEqual(counts(), initial);
  assert.deepEqual((await request(shortcut)).history, []);
});

test("reject unsafe or oversized comparisons before calling either model and stop on a mid-trial edit", async t => {
  const { engine, provider, shortcut, request, ws, action } = fixture(t);
  const old = await request(shortcut);
  const args = { action: "trial", runtimeProviderId: provider.id, revision: old.revision, body: old.body + "\n调整", sample: "本月" };
  let calls = 0;
  engine.adapterFor = () => ({
    async run(_request, emit) {
      calls++;
      ws.upsertQuickAction({ ...action, title: "他处编辑" });
      emit({ type: "completed", finalText: "不应送回" });
    },
  });
  await assert.rejects(request(shortcut, { ...args, sample: "口令是秘密" }), /凭据/);
  await assert.rejects(request(shortcut, { ...args, body: old.body + "字".repeat(3000) }), /过长/);
  assert.equal(calls, 0);
  await assert.rejects(request(shortcut, args), /变更/);
  assert.equal(calls, 1);
});

test("named inputs are required, mapped once in both trials and never taken from the clipboard", async t => {
  const { ws, engine, provider, action, shortcut, request } = fixture(t);
  ws.upsertQuickAction({ ...action, promptTemplate: "主题 {{主题}}\n发言人 {{姓名}}" });
  const original = await request(shortcut);
  const calls = [];
  engine.adapterFor = () => ({
    async run(req, emit) {
      calls.push(req.prompt);
      emit({ type: "completed", finalText: "成功" });
    },
  });
  const args = { action: "trial", revision: original.revision, runtimeProviderId: provider.id,
    body: original.body + "\n追加时间", sample: "秋季上新\n陈同学" };
  await assert.rejects(request(shortcut, args), /变量/);
  await assert.rejects(request(shortcut, { ...args, values: { 主题: "秋季上新" } }), /姓名/);
  await assert.rejects(request(shortcut, { ...args, values: { 主题: "秋季上新", 姓名: "  " } }), /姓名/);
  assert.equal(calls.length, 0);
  await request(shortcut, { ...args, values: { 主题: "秋季上新", 姓名: "陈同学" } });
  assert.deepEqual(calls, ["主题 秋季上新\n发言人 陈同学", "主题 秋季上新\n发言人 陈同学\n追加时间"]);
});

test("ordinary editor changes feed the same local undo history and built-in shortcuts stay outside the flow", async t => {
  const { engine, orgId, agent, action, partner, shortcut, ws } = fixture(t);
  const get = target => engine.handle("proactive_revision", { ...target, action: "get" });
  const builtin = ws.listQuickActions().find(item => item.kind === "agent_prompt" && item.isBuiltin);
  assert.ok(builtin);
  await assert.rejects(get({ orgId, kind: "shortcut", id: builtin.id }), /工作区/);
  const old = await get(partner);
  await engine.handle("agent_upsert", { ...agent, systemPrompt: "修改角色指令" });
  await engine.handle("quick_action_upsert", { ...action, promptTemplate: "仅保留结论\n{{input}}" });
  const fresh = await get(partner);
  assert.equal(fresh.history[0].body, old.body);
  assert.equal(fresh.history[0].action, "manual");
  const edited = await get(shortcut);
  assert.equal(edited.history[0].body, action.promptTemplate);
  assert.equal(edited.history[0].action, "manual");
  const restored = await engine.handle("proactive_revision", {
    ...shortcut, action: "restore", revision: edited.revision, confirmed: true, versionId: edited.history[0].id,
  });
  assert.equal(restored.body, action.promptTemplate);
  assert.equal(restored.history[0].body, edited.body);
  assert.notEqual(restored.revision, edited.revision);
});

test("history comparisons accept previous slot names without permitting a fresh edit to discard the new slot", async t => {
  const { engine, action, shortcut, provider } = fixture(t);
  const oldText = "列出结论和待办。\n{{input}}";
  await engine.handle("quick_action_upsert", { ...action, promptTemplate: "提取 {{主题}}" });
  const current = await engine.handle("proactive_revision", { ...shortcut, action: "get" });
  assert.equal(current.history[0].body, oldText);
  const prompts = [];
  engine.adapterFor = () => ({
    async run(req, emit) {
      prompts.push(req.prompt);
      emit({ type: "completed", finalText: "成功" });
    },
  });
  const base = { ...shortcut, revision: current.revision, body: oldText };
  await engine.handle("proactive_revision", { ...base, action: "trial", runtimeProviderId: provider.id,
    values: { input: "新版上市", 主题: "市场预热" } });
  assert.deepEqual(prompts, ["提取 市场预热", "列出结论和待办。\n新版上市"]);
  await assert.rejects(engine.handle("proactive_revision", { ...base, action: "apply", confirmed: true }), /主题/);
});

test("in-flight account and execution engine changes prevent the second preview", async t => {
  const { engine, provider, partner, ws } = fixture(t);
  let calls = 0;
  const get = () => engine.handle("proactive_revision", { ...partner, action: "get" });
  const run = current => engine.handle("proactive_revision", { ...partner, revision: current.revision,
    body: current.body + "\n简洁", action: "trial", runtimeProviderId: provider.id, sample: "文字" });
  const original = await get();
  engine.adapterFor = () => ({
    async run(_request, emit) {
      calls++;
      if (calls === 1) ws.upsertProvider({ ...provider, config: { model: "changed" } });
      if (calls === 2) engine.cloudService.getStatusSnapshot = () => ({ user: { id: "switched" } });
      emit({ type: "completed", finalText: "忽略" });
    },
  });
  await assert.rejects(run(original), /变更/);
  assert.equal(calls, 1);
  await assert.rejects(run(await get()), /变更/);
  assert.equal(calls, 2);
});
