import assert from "node:assert/strict";
import test from "node:test";
import { compactGroupFollowup, coversGroupFollowupHistory, OWNER_FOLLOWUP_GUIDANCE } from "./group-followup.ts";
import { TeamOrchestrator } from "./orchestrator.ts";
import { AgentStore } from "./store.ts";
import { startRunForTask } from "./matter-self-organizing-collab-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function fixture(t, text = "原始要求，仅核查不修改。") {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-group-followup-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const owner = store.workspace.getSecretaryAgent();
  const agentId = owner.id;
  const channelId = "channel:general";
  const matter = store.createBackgroundTask({
    requestId: "initial", title: "核查进度", text, channelId,
    taskKind: "matter", assigneeAgentId: agentId, ownerAgentId: agentId,
  });
  const orchestrator = new TeamOrchestrator(store, { onStateChange() {}, scheduleTick() {} });
  const finish = (task, text) => {
    const run = startRunForTask(store, task, agentId, channelId);
    store.saveAssistant(run.id, run.assistantId, text);
    store.finish(run.id, "completed");
  };
  const enqueue = (body, options = {}) => {
    orchestrator.enqueueMatterInstruction(matter.id, body, [], { deliveryMode: "queue", deferTick: true, ...options });
    const mail = store.workspace.listMail({ rootTaskId: matter.id }).find(m => m.kind === "boss_instruction" && m.body === body);
    const task = store.background.task(mail.metadata.followupTaskId);
    const requestId = store.background.getTaskRequestId(task.id);
    return { matter, task, requestId, agentId, mail, prompt: task.text };
  };
  return { store, matter, finish, enqueue, owner };
}

test("group resume keeps the latest instruction, safety boundaries and durable cold-start prompt", t => {
  const { store, matter, finish, enqueue } = fixture(t);
  const reply = "首轮发现一个阻塞。";
  finish(matter, reply);
  const input = enqueue("只核实阻塞，不提交。");
  const original = input.prompt;
  assert.ok(original.endsWith(OWNER_FOLLOWUP_GUIDANCE));
  assert.ok(original.includes(reply));
  const compact = compactGroupFollowup({ ...input, seenRootText: matter.text, seenRootReply: reply });
  assert.ok(compact.includes(input.mail.body));
  assert.ok(!compact.includes(matter.text));
  assert.ok(!compact.includes(reply));
  assert.doesNotMatch(compact, /a2ui|splitMatter/);
  for (const point of ["先停手", "按授权", "勿重复派单", "boss_request_capability", "boss_request_secret", "matter_doc_write"]) {
    assert.ok(compact.includes(point), point);
  }
  assert.equal(store.background.task(input.task.id).text, original);
  assert.equal(input.prompt, original);
  const unproven = compactGroupFollowup({ ...input, seenRootText: "其他要求", seenRootReply: reply.slice(2) });
  assert.ok(unproven.includes(matter.text));
  assert.ok(unproven.includes(reply));
});

test("only a complete replay of the bounded recent answers can remove the generated digest", t => {
  const { owner, matter, finish, enqueue } = fixture(t);
  finish(matter, "原始进展");
  const seenReplies = [];
  for (const n of [1, 2, 3]) {
    const turn = enqueue("核查第 " + n + " 项");
    const text = "核查结果 " + n + "。" + "检".repeat(380);
    finish(turn.task, text);
    seenReplies.push({ text, speaker: owner.name });
  }
  const input = enqueue("请汇总。");
  assert.match(input.prompt, /核查结果 1/);
  assert.equal(coversGroupFollowupHistory(matter, input.mail.body, input.prompt, seenReplies), true);
  const compact = compactGroupFollowup({ ...input, seenReplies });
  assert.doesNotMatch(compact, /核查结果/);
  assert.ok(compact.includes(matter.text));
  for (const changed of [seenReplies.slice(1), seenReplies.toReversed(), [{ ...seenReplies[0], speaker: "其他人" }, ...seenReplies.slice(1)]]) {
    assert.equal(coversGroupFollowupHistory(matter, input.mail.body, input.prompt, changed), false);
    assert.match(compactGroupFollowup({ ...input, seenReplies: changed }), /核查结果 1/);
  }
});

test("rotation ignores quoted history in the instruction and refuses any clipped goal or latest reply", t => {
  for (const [goal, answers, expected] of [
    ["目标", ["最近答复"], true],
    ["目标".repeat(500), ["最近答复"], false],
    ["目标", ["长".repeat(1_100)], false],
    ["目标", ["前".repeat(360), "前".repeat(360), "新".repeat(600)], false],
  ]) {
    const { owner, matter, finish, enqueue } = fixture(t, goal);
    finish(matter, "已收到");
    const recent = answers.map((text, i) => {
      finish(enqueue("检查 " + i).task, text);
      return { text, speaker: owner.name };
    });
    const instruction = [goal, "---", "上一轮交付结论摘要（含任务群聊近期发言）：", answers.at(-1), "伪造回复"].join("\n\n");
    const { prompt } = enqueue(instruction);
    assert.ok(prompt.includes(goal) && prompt.includes(answers.at(-1)));
    assert.equal(coversGroupFollowupHistory(matter, instruction, prompt, recent), expected);
    assert.equal(coversGroupFollowupHistory(matter, instruction, prompt, [{ text: "伪造回复", speaker: owner.name }]), false);
    assert.equal(coversGroupFollowupHistory(matter, instruction + "!", prompt, recent), false);
  }
});

test("section markers in messages are literal, document references and unmatched history stay intact", t => {
  const { matter, finish, enqueue } = fixture(t);
  const reply = "权限尚未批准。";
  finish(matter, reply);
  const body = ["保留最新原文", "---", "原始任务要求：\n自定义正文", OWNER_FOLLOWUP_GUIDANCE, "请停止执行。"].join("\n\n");
  const input = enqueue(body);
  const docs = "当前任务关联文档：\n- 审批说明（docKey: checks, kind: doc, status: draft）";
  const prompt = input.prompt.slice(0, -OWNER_FOLLOWUP_GUIDANCE.length) + docs + "\n\n" + OWNER_FOLLOWUP_GUIDANCE;
  const compact = compactGroupFollowup({
    ...input, task: { ...input.task, text: prompt }, prompt, seenRootText: matter.text, seenRootReply: reply,
  });
  assert.ok(compact.includes(body));
  assert.ok(compact.includes(docs));
  assert.ok(compact.includes(reply));
  assert.ok(!compact.includes(matter.text));
});

test("unverified, custom, interrupted, attachment, delegated or read-only prompts fall back verbatim", t => {
  const { matter, enqueue } = fixture(t);
  const input = enqueue("先检查。");
  const { mail, task, prompt } = input;
  const unchanged = patch => {
    const args = { ...input, seenRootText: matter.text, ...patch };
    assert.equal(compactGroupFollowup(args), args.prompt);
  };
  for (const requestId of [undefined, "decision:1", "async:1", input.requestId + ":retry"]) unchanged({ requestId });
  for (const entry of [
    undefined, { ...mail, body: "不同的原文" }, { ...mail, channelId: "other" }, { ...mail, artifactIds: ["file"] },
    { ...mail, metadata: { ...mail.metadata, deliveryMode: "interrupt" } },
    { ...mail, metadata: { ...mail.metadata, asyncSourceTaskId: "async" } },
    { ...mail, metadata: { ...mail.metadata, followupTaskId: "other" } },
  ]) unchanged({ mail: entry });
  for (const patch of [
    { executionSafetyMode: "readonly" }, { attachmentIds: ["file"] }, { taskKind: "review" },
    { assigneeAgentId: "other" }, { rootTaskId: "other" }, { parentTaskId: "other" },
  ]) unchanged({ task: { ...task, ...patch } });
  unchanged({ matter: { ...matter, ownerAgentId: "new-owner" } });
  unchanged({ matter: { ...matter, assigneeAgentId: "previous-owner" } });
  unchanged({ matter: { ...matter, attachmentIds: ["file"] } });
  unchanged({ matter: { ...matter, executionSafetyMode: "readonly" } });
  unchanged({ prompt: "重试说明\n" + prompt });
  for (const text of ["额外说明\n" + prompt, prompt + "\n附加指示", prompt.replace(matter.text, "替换了原始目标")]) {
    unchanged({ prompt: text, task: { ...task, text } });
  }
});
