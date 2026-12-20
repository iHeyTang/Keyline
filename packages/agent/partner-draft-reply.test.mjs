import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { keylineProvider } from "./keyline-ai.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import { PartnerCreationService } from "./partner-creation.ts";
import { partnerCreationReply } from "./partner-creation-reply.ts";

const brief = "用keyline自带的ai作为引擎吧，一个单独用来处理简单任务的智能体，名字的话你想想起一个有趣的名字";
const profile = {
  name: "奶酪球", roleTitle: "Specialist Partner", description: "整理简单任务与日常待办。",
  systemPrompt: "你是奶酪球，帮用户独立处理日常简单任务。", skillIds: ["uninstalled"],
  runtimeProviderId: "rt:codex", model: "ignore-me", defaultCwd: "/tmp/invented",
};
const fence = data => ["```keyline-card", JSON.stringify(data), "```"].join("\n");
const card = (changes = {}) => fence({ type: "partner_creation", ...profile, ...changes });

function setup(t, text = brief) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-reply-draft-"));
  const store = new AgentStore(dir);
  const { workspace } = store;
  const orgId = workspace.upsertOrganization({ name: "测试组织" }).id;
  workspace.setActiveOrganizationId(orgId);
  workspace.upsertProvider(keylineProvider(true));
  const generator = workspace.upsertProvider({
    id: "rt:our-cli", name: "本轮生成引擎", kind: "cli_process", preset: "custom", command: process.execPath, available: true,
  });
  const owner = workspace.upsertAgent({ orgId, name: "小扣", runtimeProviderId: generator.id });
  const channelId = workspace.ensureAgentDirectChannel(owner).id;
  const base = { orgId, ownerAgentId: owner.id, assigneeAgentId: owner.id, channelId, title: "创建伙伴" };
  const task = store.createBackgroundTask({ ...base, text, requestId: "root" });
  let index = 0;
  const start = (instruction) => {
    const turn = instruction ? store.createBackgroundTask({
      ...base, requestId: "turn-" + index, taskKind: "followup", parentTaskId: task.id, rootTaskId: task.id, text: instruction,
    }) : task;
    const run = store.begin({ requestId: "run-" + ++index, channelId, text: turn.text, agentId: owner.id }, turn.text, turn.id);
    store.event(run.id, "started", { provider: generator.id, runtimeKind: generator.kind });
    return run;
  };
  const first = start();
  const host = {
    store, publish() {}, saved() {},
    generate: t.mock.fn(async () => { throw new Error("should never run legacy generation"); }),
    checkRuntime: async providerId => ({
      catalog: { providerId, configuredDefault: "default-model", models: [{ id: "default-model", displayName: "Default" }, { id: "small", displayName: "Small" }] },
    }),
  };
  const service = new PartnerCreationService(host);
  const current = () => store.background.task(task.id);
  const action = (action, opts = {}) => service.action({
    action, taskId: task.id, revision: current().partnerCreation.revision, ...opts,
  });
  const finish = (run, result) => {
    store.saveAssistant(run.id, run.assistantId, result);
    store.finish(run.id, "completed");
  };
  t.after(() => {
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    assert.equal(host.generate.mock.callCount(), 0);
  });
  return { store, service, first, task, current, start, finish, action, owner, generator, host };
}

test("a real matter run produces one editable reference, distinct from the requested Keyline runtime", async t => {
  const { store, service, first, task, current, finish, action, owner, generator } = setup(t);
  const prompt = service.replyPrompt(task);
  assert.ok(prompt.includes(brief));
  assert.doesNotMatch(prompt, /不要输出任何 Markdown/);
  const schema = JSON.parse(prompt.split("```keyline-card\n")[1].split("\n```")[0]);
  assert.equal(schema.type, "partner_creation");
  assert.ok(schema.name && schema.systemPrompt && schema.appearance);
  const intro = "请核对这份草稿。\n\n";
  const tail = "\n\n可以再调整名字。";
  const answer = await service.acceptReply(task, first.id, intro + card() + tail);
  assert.equal(answer, intro + partnerCreationReply(task.id, first.id) + tail);
  finish(first, answer);
  const state = current().partnerCreation;
  assert.equal(state.phase, "draft");
  assert.equal(state.replyRunId, first.id);
  assert.equal(state.generatorName, generator.name);
  assert.equal(state.runtimeProviderId, KEYLINE_RUNTIME_ID);
  assert.equal(state.runtimeSource, "explicit");
  assert.equal(state.model, undefined);
  assert.equal(state.draft.name, "奶酪球");
  assert.equal(state.draft.workspacePolicy, "isolated_dir");
  assert.equal(state.draft.defaultCwd, "");
  assert.match(state.draft.roleTitle, /日常/);
  assert.deepEqual(state.draft.skillIds, []);
  assert.equal(store.workspace.listAgents(false, task.orgId).length, 1);
  assert.equal(store.nextBackgroundTask(), undefined);
  await action("confirm");
  await action("confirm");
  assert.equal(current().ownerAgentId, owner.id);
  assert.equal(store.workspace.listAgents(false, task.orgId).length, 2);
  const saved = store.workspace.getAgent(current().partnerCreation.savedAgentId);
  assert.equal(saved.runtimeProviderId, KEYLINE_RUNTIME_ID);
  assert.equal(saved.runtimeOverride?.model, undefined);
  assert.equal(saved.name, "奶酪球");
  assert.equal(saved.mcpPolicy.partnerAdmin, false);
});

test("only requested profile fields change on a follow-up and a concurrent card edit wins", async t => {
  const { store, service, first, task, current, action, finish, start } = setup(t);
  finish(first, await service.acceptReply(task, first.id, JSON.stringify(profile)));
  await action("update", {
    runtimeProviderId: KEYLINE_RUNTIME_ID, model: "small", pinProviderSlot: true,
    draft: { name: "栗子", roleTitle: "日程助理", defaultCwd: "/tmp/planner", description: "整理日程", systemPrompt: "你是栗子，请保留我的偏好。" },
  });
  const manual = current();
  assert.equal(manual.partnerCreation.phase, "draft");
  const prompt = service.replyPrompt(manual);
  assert.ok(prompt.includes("普通问题直接回答") && prompt.includes("栗子") && prompt.includes(brief));
  const ask = "这个名字是什么意思？";
  const question = start(ask);
  const answer = "它是一种坚果。";
  assert.equal(await service.acceptReply(manual, question.id, answer, ask), answer);
  assert.equal(await service.acceptReply(manual, question.id, JSON.stringify(profile), ask), JSON.stringify(profile));
  assert.deepEqual(current().partnerCreation, manual.partnerCreation);
  finish(question, answer);
  const edit = "名字改成榛子";
  const turn = start(edit);
  const revised = await service.acceptReply(manual, turn.id, card(), edit);
  assert.equal(revised, partnerCreationReply(task.id, turn.id));
  finish(turn, revised);
  const next = current().partnerCreation;
  assert.equal(next.draft.name, "榛子");
  assert.equal(next.draft.roleTitle, "日程助理");
  assert.equal(next.draft.systemPrompt, "你是榛子，请保留我的偏好。");
  assert.equal(next.draft.defaultCwd, "/tmp/planner");
  assert.equal(next.draft.description, "整理日程");
  assert.equal(next.runtimeSource, "manual");
  assert.equal(next.model, "small");
  assert.equal(next.pinProviderSlot, true);
  assert.deepEqual(next.draft.avatarMofli, manual.partnerCreation.draft.avatarMofli);
  const stale = current();
  const late = start("换个名字");
  await action("update", { draft: { name: "最终决定" } });
  assert.match(await service.acceptReply(stale, late.id, card(), "换个名字"), /已更新/);
  assert.equal(current().partnerCreation.draft.name, "最终决定");
  assert.equal(store.workspace.listAgents(false, task.orgId).length, 1);
});

test("malformed, forged, unrelated or multiple snippets cannot write a draft", async t => {
  const { service, first, current, task, store } = setup(t);
  for (const text of [
    "已经创建完成。", card({ taskId: "wrong" }), card({ phase: "saved" }), card({ description: "" }),
    card() + "\n\n" + card(), card().slice(0, -3), fence({ type: "other", ...profile }),
    "````markdown\n" + card() + "\n````",
  ]) {
    assert.match(await service.acceptReply(task, first.id, text), /未保存/);
    assert.equal(current().partnerCreation, undefined);
  }
  assert.match(await service.acceptReply(task, "wrong", card()), /已更新/);
  assert.equal(current().partnerCreation, undefined);
  assert.equal(store.workspace.listAgents(false, task.orgId).length, 1);
});

test("a model-only follow-up uses the user's selection and leaves the edited profile intact", async t => {
  const { service, first, task, current, action, start, finish } = setup(t);
  const other = fence({ type: "action", action: "open_settings" }) + "\r\n\r\n";
  const reply = await service.acceptReply(task, first.id, other + card().replaceAll("\n", "\r\n"));
  assert.equal(reply, other + partnerCreationReply(task.id, first.id));
  finish(first, reply);
  await action("update", { draft: { name: "榛子", defaultCwd: "/tmp/notes" } });
  const { draft } = current().partnerCreation;
  for (const [instruction, model] of [["模型换成 small", "small"], ["改回默认模型", undefined]]) {
    const turn = start(instruction);
    const result = await service.acceptReply(current(), turn.id, card({ name: "不应采纳" }), instruction);
    assert.equal(result, partnerCreationReply(task.id, turn.id));
    finish(turn, result);
    const state = current().partnerCreation;
    assert.equal(state.model, model);
    assert.equal(state.runtimeProviderId, KEYLINE_RUNTIME_ID);
    assert.deepEqual(state.draft, draft);
  }
});

test("an unavailable model blocks confirmation without losing the card, retry and cancel never regenerate", async t => {
  const { service, first, task, current, action, finish, store } = setup(t, "使用 Keyline AI，模型 unavailable，处理简单任务");
  finish(first, await service.acceptReply(task, first.id, card()));
  assert.equal(current().partnerCreation.phase, "blocked");
  assert.equal(current().partnerCreation.draft.name, profile.name);
  await assert.rejects(action("confirm"));
  await action("retry");
  assert.equal(current().partnerCreation.phase, "blocked");
  await action("update", { runtimeProviderId: KEYLINE_RUNTIME_ID, model: "small" });
  assert.equal(current().partnerCreation.phase, "draft");
  await assert.rejects(action("refine", { instruction: "换个名字" }), /任务对话/);
  await assert.rejects(action("use_local"), /任务对话/);
  await action("cancel");
  assert.equal(current().partnerCreation.phase, "cancelled");
  assert.equal(current().status, "completed");
  assert.equal(store.workspace.listAgents(false, task.orgId).length, 1);
});

test("a stop during runtime verification discards the late response before binding a card", async t => {
  const { host, task, first, service, current } = setup(t);
  const controller = new AbortController();
  const check = Promise.withResolvers();
  host.checkRuntime = () => check.promise;
  const output = service.acceptReply(task, first.id, card(), undefined, controller.signal);
  controller.abort();
  assert.equal(await output, "");
  check.resolve({});
  assert.equal(current().partnerCreation, undefined);
  assert.equal(await service.acceptReply(task, first.id, card(), undefined, controller.signal), "");
});
