import assert from "node:assert/strict";
import test from "node:test";
import { compactGroupFollowup, coversGroupFollowupHistory, OWNER_FOLLOWUP_GUIDANCE } from "./group-followup.ts";
import { TeamOrchestrator } from "./orchestrator.ts";
import { AgentStore } from "./store.ts";
import { finishTaskWithReply, startRunForTask } from "./matter-self-organizing-collab-fixture.mjs";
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
  const orchestrator = new TeamOrchestrator(store, {
    onStateChange() {}, scheduleTick() {}, hasAvailableRuntime: () => true,
  });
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
  return { store, matter, finish, enqueue, owner, orchestrator };
}

function synthesisFixture(t, { legacy = false } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { store, matter, finish, enqueue, owner, orchestrator } = fixture(t, "先完成首个后台步骤。");
  const finishTurn = (task, reply) =>
    finishTaskWithReply(store, orchestrator, task, owner.id, matter.channelId, reply);
  const createSubtask = (title) => store.createBackgroundTask({
    requestId: `plan:${matter.id}:${title}`, title, text: title, channelId: matter.channelId,
    taskKind: "subtask", assigneeAgentId: owner.id, rootTaskId: matter.id, parentTaskId: matter.id,
  });
  const summaries = () => store.listFollowupsForMatter(matter.id)
    .filter(task => store.background.getTaskRequestId(task.id)?.startsWith(`finalize:${matter.id}`));
  const notices = () => store.workspace.listMatterRelayMail(matter.id)
    .filter(mail => mail.metadata?.systemNotice === "finalizing");

  finish(matter, "已启动首个后台步骤。");
  const originalStep = createSubtask("首个后台步骤");
  if (legacy) {
    finish(originalStep, "首个步骤成果");
    store.workspace.sendMail({
      channelId: matter.channelId, taskId: matter.id, rootTaskId: matter.id, kind: "status",
      subject: "进入最终汇总", body: "全部 1 项子步骤已完成。",
      metadata: { systemNotice: "finalizing", waveId: matter.id, subtaskCount: 1 },
    });
    store.createBackgroundTask({
      requestId: `finalize:${matter.id}`, title: "最终汇总交付", text: "首个步骤成果", channelId: matter.channelId,
      taskKind: "followup", assigneeAgentId: owner.id, rootTaskId: matter.id, parentTaskId: matter.id,
    });
  } else {
    finishTurn(originalStep, "首个步骤成果");
  }
  assert.equal(summaries().length, 1);
  finishTurn(summaries()[0], "首轮交付");
  assert.equal(summaries().length, 1);
  assert.deepEqual(notices().map(mail => mail.metadata.synthesizedSubtaskIds), [legacy ? undefined : [originalStep.id]]);
  return { store, matter, enqueue, finishTurn, createSubtask, summaries, notices, originalStep };
}

test("an ordinary follow-up does not summarize historical steps again", t => {
  const { store, matter, enqueue, finishTurn, summaries, notices } = synthesisFixture(t);
  t.mock.timers.tick(2_000);
  const { task } = enqueue("首个步骤的结果是什么？");
  finishTurn(task, "这是普通跟进的答复。");
  assert.equal(summaries().length, 1);
  assert.equal(notices().length, 1);
  assert.equal(store.background.task(matter.id).matterPhase, "completed");
  assert.equal(store.background.task(matter.id).bossSummary, "这是普通跟进的答复。");
});

test("a follow-up with a new subtask summarizes only its new result", t => {
  const { store, matter, enqueue, finishTurn, createSubtask, summaries, notices, originalStep } = synthesisFixture(t);
  // The old step is still within the wave's one-second dispatch tolerance.
  t.mock.timers.tick(100);
  const { task } = enqueue("请再完成一个后台步骤。");
  const newStep = createSubtask("新增后台步骤");
  finishTurn(newStep, "新增步骤成果");
  assert.equal(summaries().length, 1, "wait for the active owner follow-up to finish");
  finishTurn(task, "新增步骤已经返回结果。");

  assert.equal(summaries().length, 2);
  assert.match(summaries()[1].text, /新增步骤成果/);
  assert.doesNotMatch(summaries()[1].text, /首个步骤成果/);
  assert.deepEqual(notices().map(mail => mail.metadata.synthesizedSubtaskIds), [[originalStep.id], [newStep.id]]);
  finishTurn(summaries()[1], "新增成果已交付。");
  assert.equal(summaries().length, 2);
  assert.equal(store.background.task(matter.id).matterPhase, "completed");
});

test("an ordinary follow-up does not replay a legacy summary without step IDs", t => {
  const { enqueue, finishTurn, summaries, notices } = synthesisFixture(t, { legacy: true });
  t.mock.timers.tick(2_000);
  finishTurn(enqueue("请说明刚才的成果。").task, "已说明首轮成果。");
  assert.equal(summaries().length, 1);
  assert.equal(notices().length, 1);
});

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
  unchanged({ matter: { ...matter, assigneeAgentId: "previous-owner" } });
  unchanged({ matter: { ...matter, attachmentIds: ["file"] } });
  unchanged({ matter: { ...matter, executionSafetyMode: "readonly" } });
  unchanged({ prompt: "重试说明\n" + prompt });
  for (const text of ["额外说明\n" + prompt, prompt + "\n附加指示", prompt.replace(matter.text, "替换了原始目标")]) {
    unchanged({ prompt: text, task: { ...task, text } });
  }
});

test("historical runtime warnings do not displace progress or remove quoted user text", t => {
  const {matter, finish, enqueue} = fixture(t);
  const warning = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 96h19m12s.";
  finish(matter, "首阶段已核实");
  const first = enqueue("继续检查");
  finish(first.task, warning);
  const next = enqueue("请解释 " + warning);
  assert.equal(next.prompt.split(warning).length, 2);
  assert.match(next.prompt, /首阶段已核实/);
});
