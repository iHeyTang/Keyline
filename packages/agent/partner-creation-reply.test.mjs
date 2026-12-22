import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { partnerCreationReply } from "./partner-creation-reply.ts";

const oldAck = "已建立伙伴创建任务，确认名片后才会保存伙伴。";
const expected = id => ['```keyline-card', '{"type":"partner_creation","taskId":"' + id + '"}', '```'].join("\n");
const draft = () => ({
  phase: "draft", revision: 1, startedAt: Date.now(), isFirstPartner: false,
  draft: { name: "闪豆", description: "帮忙整理待办", systemPrompt: "内部配置" },
});

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-creation-reply-"));
  const env = { store: new AgentStore(dir) };
  t.after(() => { env.store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { workspace } = env.store;
  const orgId = workspace.upsertOrganization({ name: "当前组织" }).id;
  workspace.setActiveOrganizationId(orgId);
  const owner = workspace.upsertAgent({ orgId, name: "真实负责人" });
  const channelId = workspace.ensureAgentDirectChannel(owner).id;
  return {
    store: env.store, owner, channelId, orgId,
    input: { requestId: "partner-create", orgId, ownerAgentId: owner.id, channelId, title: "创建伙伴", text: "帮我创建伙伴" },
    reopen() {
      env.store.close();
      env.store = new AgentStore(dir);
      return env.store;
    },
  };
}

test("a normal run owns its reply and lifecycle, including after attaching, refining and saving a card", t => {
  const { store, input, owner, channelId, orgId, reopen } = setup(t);
  const root = store.createBackgroundTask({ ...input, assigneeAgentId: owner.id, bossSummary: "处理中" });
  const row = () => {
    const { updated_at, partner_creation_json, ...other } = store.db.prepare(
      "SELECT * FROM background_tasks WHERE id = ?").get(root.id);
    return other;
  };
  const run = store.begin({ requestId: "real-agent", channelId, agentId: owner.id, text: root.text }, root.text, root.id);
  const card = { ...draft(), replyRunId: run.id, instructions: [{ id: "ignored", text: "不重复投影", at: Date.now() }] };
  const running = row();
  assert.equal(store.attachPartnerDraft(root.id, { ...card, replyRunId: "unrelated" }), false);
  assert.equal(store.attachPartnerDraft(root.id, card), true);
  assert.equal(store.attachPartnerDraft(root.id, card), false);
  assert.deepEqual(row(), running);
  assert.equal(store.getMatterXray(root.id).matter.task.result, undefined);
  const ref = partnerCreationReply(root.id, run.id);
  assert.equal(ref, ['```keyline-card', '{"type":"partner_creation","taskId":"' + root.id + '","runId":"' + run.id + '"}', '```'].join("\n"));
  const answer = "这是准备好的名片。\n\n" + ref + "\n\n检查后可以保存。";
  store.saveAssistant(run.id, run.assistantId, answer);
  store.finish(run.id, "completed");
  assert.equal(store.setMatterDisposition(root.id, "waiting", {
    waitingMeta: { onWakeAction: "auto_resume", setAt: Date.now(), wakeAt: Date.now() + 60_000 },
  }).task.disposition, "waiting");
  assert.equal(store.setMatterDisposition(root.id, "closed").task.disposition, "closed");
  for (const task of [store.getMatterXray(root.id).matter.task, store.listMatters({ orgId })[0].task,
    store.snapshot(undefined, channelId).tasks[0]]) {
    assert.equal(task.result.text, answer);
    assert.equal(task.partnerCreation.replyRunId, run.id);
  }
  assert.ok(!store.getMatterXray(root.id).timeline.some(entry => entry.body === "不重复投影"));
  assert.doesNotMatch(JSON.stringify(store.getMatterNavigation(root.id)), /不重复投影|内部配置/);
  const followup = store.createBackgroundTask({
    ...input, requestId: "regular-followup", taskKind: "followup", text: "换个名字",
    parentTaskId: root.id, rootTaskId: root.id, assigneeAgentId: owner.id,
  });
  const second = store.begin({ requestId: "second-answer", channelId, agentId: owner.id, text: followup.text }, followup.text, followup.id);
  const revised = { ...card, revision: 2, replyRunId: second.id };
  assert.equal(store.attachPartnerDraft(root.id, revised, 1), true);
  assert.equal(store.attachPartnerDraft(root.id, revised, 1), false);
  assert.equal(store.attachPartnerDraft(root.id, { ...card, revision: 3 }, 1), false);
  const nextAnswer = partnerCreationReply(root.id, second.id);
  store.saveAssistant(second.id, second.assistantId, nextAnswer);
  store.finish(second.id, "completed");
  const before = row();
  store.transitionPartnerCreation(root.id, 2, current => ({ ...current, phase: "saving" }));
  assert.deepEqual(row(), before);
  const partner = store.workspace.upsertAgent({ name: "闪豆", orgId });
  store.transitionPartnerCreation(root.id, 3, current => ({ ...current, phase: "saved", savedAgentId: partner.id }));
  assert.deepEqual(row(), before);
  assert.equal(store.attachPartnerDraft(root.id, { ...revised, revision: 5 }, 4), false);
  const db = reopen();
  const result = db.getMatterXray(root.id).matter.task;
  assert.equal(result.ownerAgentId, owner.id);
  assert.equal(result.partnerCreation.savedAgentId, partner.id);
  assert.equal(result.partnerCreation.replyRunId, second.id);
  assert.equal(result.result.text, answer);
  assert.equal(db.listFollowupsForMatter(root.id)[0].result.text, nextAnswer);
});

test("an interrupted card confirmation can resume without reopening the completed task or changing its reply", t => {
  const { store, input, owner, channelId, reopen } = setup(t);
  const root = store.createBackgroundTask({ ...input, assigneeAgentId: owner.id });
  const run = store.begin({ requestId: "real-agent", channelId, agentId: owner.id, text: root.text }, root.text, root.id);
  const reply = partnerCreationReply(root.id, run.id);
  store.saveAssistant(run.id, run.assistantId, reply);
  store.finish(run.id, "completed");
  const closed = store.setMatterDisposition(root.id, "closed").task;
  assert.equal(store.attachPartnerDraft(root.id, { ...draft(), replyRunId: run.id }), true);
  store.transitionPartnerCreation(root.id, 1, current => ({ ...current, phase: "saving" }));
  const db = reopen();
  const after = db.getMatterXray(root.id).matter.task;
  assert.equal(after.partnerCreation.phase, "draft");
  assert.equal(after.partnerCreation.revision, 3);
  assert.match(after.partnerCreation.issue, /重启/);
  assert.equal(after.status, "completed");
  assert.equal(after.disposition, "closed");
  assert.equal(after.finishedAt, closed.finishedAt);
  assert.equal(after.result.text, reply);
  assert.equal(db.nextBackgroundTask(), undefined);
});

test("a card never prevents normal interruption recovery, retries, reassignment or stopping", t => {
  const { store, input, owner, channelId, orgId, reopen } = setup(t);
  const root = store.createBackgroundTask({ ...input, assigneeAgentId: owner.id });
  const run = store.begin({ requestId: "first-run", channelId, agentId: owner.id, text: root.text }, root.text, root.id);
  const card = { ...draft(), replyRunId: run.id };
  assert.equal(store.attachPartnerDraft(root.id, card), true);
  const db = reopen();
  const interrupted = db.background.task(root.id);
  assert.equal(interrupted.status, "interrupted");
  assert.deepEqual(interrupted.partnerCreation, card);
  assert.equal(db.retryBackgroundTask(root.id), root.id);
  assert.equal(db.nextBackgroundTask().task.id, root.id);
  assert.equal(db.queuedBackgroundTasks()[0].task.id, root.id);
  assert.equal(db.background.task(root.id).result, undefined);
  const alternate = db.workspace.upsertAgent({ name: "另一位伙伴", orgId });
  db.background.reassignTask(root.id, alternate.id, undefined, Date.now());
  db.background.requeueWithFeedback(root.id, "继续", Date.now());
  const next = db.begin({ requestId: "second-run", channelId, agentId: alternate.id, text: root.text }, root.text, root.id);
  db.finish(next.id, "stopped");
  assert.equal(db.background.task(root.id).status, "stopped");
  assert.equal(db.background.task(root.id).assigneeAgentId, alternate.id);
  assert.equal(db.background.markSkipped(root.id, "跳过", Date.now()).status, "completed");
});

test("legacy tasks keep one result and persisted local reply, and refinements are user messages", t => {
  const { store, input, owner, orgId, channelId, reopen } = setup(t);
  const { task } = store.startPartnerCreation(input, { ...draft(), phase: "generating", draft: undefined });
  const reply = expected(task.id);
  const original = store.db.prepare("SELECT text FROM messages WHERE run_id = ? AND role = 'assistant'").get(task.sourceRunId);
  assert.equal(original.text, reply);
  assert.equal(store.startPartnerCreation(input, draft()).created, false);
  const assertProjection = (db, phase) => {
    const { matter } = db.getMatterXray(task.id);
    const [list] = db.listMatters({ orgId });
    const snapshot = db.snapshot(undefined, channelId);
    const chat = snapshot.messages.filter(m => m.role === "assistant");
    assert.equal(chat.length, 1);
    assert.equal(chat[0].text, reply);
    assert.equal(chat[0].senderAgentId, owner.id);
    assert.equal(snapshot.messages[0].text, input.text);
    for (const row of [matter.task, list.task, snapshot.tasks[0], db.backgroundDetail(task.id).task]) {
      assert.deepEqual(row.result, { text: reply, artifacts: [] });
      assert.equal(row.partnerCreation.phase, phase);
      assert.equal(row.assigneeAgentId, owner.id);
      assert.equal(row.ownerAgentId, owner.id);
      assert.equal(row.title, input.title);
    }
    assert.equal(matter.ownerAgentId, owner.id);
    assert.doesNotMatch(list.bossSummary + matter.bossSummary, /keyline-card|partner_creation/);
  };
  assertProjection(store, "generating");
  const at = Date.now();
  store.transitionPartnerCreation(task.id, 1, state => ({
    ...state, ...draft(), instructions: [{ id: "first", text: "加上整理待办", at }, { id: "second", text: "换个名字", at }],
  }));
  assertProjection(store, "draft");
  const partner = store.workspace.upsertAgent({ name: "闪豆", orgId });
  store.transitionPartnerCreation(task.id, 2, state => ({ ...state, phase: "saved", savedAgentId: partner.id }));
  store.db.prepare("UPDATE background_tasks SET boss_summary = NULL WHERE id = ?").run(task.id);
  const db = reopen();
  assertProjection(db, "saved");
  const { timeline } = db.getMatterXray(task.id);
  assert.deepEqual(timeline.map(item => [item.id, item.kind, item.subKind, item.body]), [
    ["mail:first", "mail", "boss_instruction", "加上整理待办"],
    ["mail:second", "mail", "boss_instruction", "换个名字"],
  ]);
  assert.deepEqual(db.getMatterNavigation(task.id).timeline, timeline);
  assert.deepEqual(db.workspace.listMail({ rootTaskId: task.id }), []);
  assert.equal(db.nextBackgroundTask(), undefined);
});

test("old local acknowledgement projects on earlier chat pages without rewriting the database", t => {
  const { store, input, channelId, reopen } = setup(t);
  const { task } = store.startPartnerCreation(input, draft());
  store.db.prepare("UPDATE messages SET text = ? WHERE run_id = ? AND role = 'assistant'").run(oldAck, task.sourceRunId);
  store.db.prepare("UPDATE background_tasks SET owner_agent_id = 'system:partner-creation', assignee_agent_id = NULL WHERE id = ?").run(task.id);
  const next = store.startPartnerCreation({ ...input, requestId: "another" }, draft()).task;
  const db = reopen();
  const page = db.snapshot(next.sourceRunId, channelId);
  assert.equal(page.tasks.length, 1);
  assert.equal(page.tasks[0].id, task.id);
  assert.equal(page.tasks[0].ownerAgentId, undefined);
  const reply = page.messages.find(m => m.role === "assistant");
  assert.equal(reply.text, expected(task.id));
  assert.equal(db.db.prepare("SELECT text FROM messages WHERE id = ?").get(reply.id).text, oldAck);
  db.saveAssistant(task.sourceRunId, reply.id, "另一条真实回答");
  assert.equal(db.snapshot(next.sourceRunId, channelId).messages.find(m => m.id === reply.id).text, "另一条真实回答");
});

test("an existing chat reply with the same text is never replaced, nor are ordinary task results", t => {
  const { store, owner, input, orgId, channelId } = setup(t);
  const prompt = "原任务";
  const source = store.begin({ requestId: "actual-chat", channelId, agentId: owner.id, text: prompt }, prompt);
  store.saveAssistant(source.id, source.assistantId, oldAck);
  store.finish(source.id, "completed");
  const { task } = store.startPartnerCreation({ ...input, sourceRunId: source.id }, draft());
  assert.equal(store.snapshot(undefined, channelId).messages.find(m => m.role === "assistant").text, oldAck);
  assert.equal(store.getMatterXray(task.id).matter.task.result.text, expected(task.id));
  const ordinary = store.createBackgroundTask({
    requestId: "ordinary", title: "普通任务", text: prompt, orgId, channelId, assigneeAgentId: owner.id,
  });
  const run = store.begin({ requestId: "actual-run", channelId, agentId: owner.id, text: prompt }, prompt, ordinary.id);
  store.saveAssistant(run.id, run.assistantId, "真实结果");
  store.finish(run.id, "completed");
  assert.equal(store.getMatterXray(ordinary.id).matter.task.result.text, "真实结果");
});

test("ownerless tasks have no placeholder or implicit cross-organization owner", t => {
  const { store, input } = setup(t);
  const orgId = store.workspace.upsertOrganization({ name: "新组织" }).id;
  const data = { ...input, orgId, channelId: undefined };
  assert.throws(() => store.startPartnerCreation(data, draft()), /负责人/);
  const { task } = store.startPartnerCreation({ ...data, ownerAgentId: undefined }, { ...draft(), isFirstPartner: true });
  assert.equal(task.ownerAgentId, undefined);
  assert.equal(task.assigneeAgentId, undefined);
  assert.equal(store.getMatterXray(task.id).matter.ownerAgentId, "");
  const partner = store.workspace.upsertAgent({ orgId, name: "首位伙伴" });
  const saved = store.transitionPartnerCreation(task.id, 1, current => ({
    ...current, phase: "saved", savedAgentId: partner.id,
  }));
  assert.equal(saved.ownerAgentId, partner.id);
  assert.equal(saved.assigneeAgentId, undefined);
});
