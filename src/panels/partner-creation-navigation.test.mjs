import assert from "node:assert/strict";
import test from "node:test";
import { newestPartnerTask, shouldStartPartnerCreation } from "./partner-creation-navigation.ts";
import { isPartnerSetupPending, resolveMatterSidebarStatus } from "../shared/matter-disposition.ts";
import { buildMatterThreadModel } from "../shared/matter-thread-order.ts";
import { classifyMatterTimelineItem } from "../shared/matter-thread-presentation.ts";
import { readFileSync } from "node:fs";

test("only explicit, standalone creation commands request a card from chat", () => {
  const draft = { attachments: [], text: "帮我创建一个处理琐事的伙伴，使用 Keyline AI" };
  assert.equal(shouldStartPartnerCreation(draft), true);
  assert.equal(shouldStartPartnerCreation({ attachments: [], text:
    "用keyline自带的ai作为引擎吧，一个单独用来处理简单任务的智能体，名字的话你想想起一个有趣的名字" }), true);
  for (const text of ["帮我处理琐事", "帮我优化创建伙伴的页面", "请问怎么新建伙伴？", "不要帮我创建伙伴"]) {
    assert.equal(shouldStartPartnerCreation({ ...draft, text }), false, text);
  }
  for (const extra of [{ command: {} }, { skills: [{}] }, { attachments: [{}] }, { contextRefs: [{}] }, { quotes: [{}] }, { replyTo: {} }, { task: {} }]) {
    assert.equal(shouldStartPartnerCreation({ ...draft, ...extra }), false);
  }
});

const creation = (phase, revision, matterPhase = "needs_boss", disposition = "needs_action") => ({
  task: { id: "setup", partnerCreation: { phase, revision } },
  pendingDecisionCount: 0, matterPhase, disposition,
});

test("a delayed task detail response cannot replace a newer receipt", () => {
  const draft = creation("draft", 5);
  const receipt = creation("saved", 7, "completed", "closed");
  assert.equal(newestPartnerTask(undefined, draft), draft.task);
  assert.equal(newestPartnerTask(draft, receipt), receipt.task);
  assert.equal(newestPartnerTask(receipt, draft), receipt.task);
  assert.equal(newestPartnerTask({ task: { id: "ordinary" } }), undefined);
});

test("a card has no impact on sidebar status or task controls", () => {
  for (const phase of ["draft", "blocked", "saved", "cancelled"]) {
    const matter = creation(phase, 1, "completed", "needs_review");
    matter.task.partnerCreation.replyRunId = "run-1";
    const ordinary = { ...matter, task: { id: "setup" } };
    assert.equal(isPartnerSetupPending(matter), false);
    assert.deepEqual(resolveMatterSidebarStatus(matter, "完成"), resolveMatterSidebarStatus(ordinary, "完成"));
  }
});

test("single-partner mode removes QuickCreatePartnerModal and partner_creation dispatch from AgentWorkspaceWindow", () => {
  const workspace = readFileSync(new URL("./AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  const view = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  const chat = readFileSync(new URL("./ChatTurnRow.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(workspace + chat + view, /pp-partner-task-thread|rootReplyCard|<PartnerCreationCard|<QuickCreatePartnerModal|isPartnerSetup\s*\?/);
  assert.doesNotMatch(view, /partnerCreation|AgentGlyph|creationHint|>Keyline</);
  assert.doesNotMatch(workspace, /replyFormat:\s*"partner_creation"/);
  assert.match(workspace, /onInstructMatter=\{handleInstructMatter\}/);
  assert.match(view, /className="pp-assistant-body">\s*<AgentMarkdown\s+text=\{matter.task.result.text\}/);
  assert.match(view, /className="pp-task-thread-composer"[\s\S]*<IsolatedAgentComposer/);
});

test("the timeline only uses real messages and results, even with a draft or a receipt", () => {
  for (const phase of ["draft", "saved", "cancelled"]) {
    const matter = creation(phase, 6);
    Object.assign(matter.task, { createdAt: 10, updatedAt: 80, finishedAt: 40, status: "completed" });
    matter.task.partnerCreation.instructions = [{ id: "ignored", text: "旧记录", at: 40 }];
    assert.ok(!buildMatterThreadModel({ matter, timeline: [] }).hasRootReport);
    matter.task.result = { text: ['```keyline-card', '{"type":"partner_creation","taskId":"setup"}', '```'].join("\n") };
    const timeline = [
      { id: "next", kind: "mail", subKind: "boss_instruction", at: 60, body: "把这句话改写为两条待办" },
      { id: "answer", kind: "followup", subKind: "followup_completed", at: 75, body: "第一条" },
    ];
    const { entries } = buildMatterThreadModel({ matter, timeline });
    assert.deepEqual(entries.map(e => e.id), ["root-report", "next", "answer"]);
    assert.equal(classifyMatterTimelineItem(entries[1].item, { timeline, rootTaskId: "setup" }).kind, "user_bubble");
    assert.equal(entries[0].kind, "root_report");
    assert.equal(isPartnerSetupPending(matter), false);
  }
});
