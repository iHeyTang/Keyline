import assert from "node:assert/strict";
import test from "node:test";
import { newestPartnerTask, shouldStartPartnerCreation } from "./partner-creation-navigation.ts";
import { isPartnerSetupPending, resolveMatterSidebarStatus } from "../shared/matter-disposition.ts";
import { buildMatterThreadModel } from "../shared/matter-thread-order.ts";
import { classifyMatterTimelineItem } from "../shared/matter-thread-presentation.ts";
import { readFileSync } from "node:fs";

test("only explicit, standalone creation commands enter the host task from chat", () => {
  const draft = { attachments: [], text: "帮我创建一个处理琐事的伙伴，使用 Keyline AI" };
  assert.equal(shouldStartPartnerCreation(draft), true);
  for (const text of ["帮我处理琐事", "帮我优化创建伙伴的页面", "请问怎么新建伙伴？", "不要帮我创建伙伴"]) {
    assert.equal(shouldStartPartnerCreation({ ...draft, text }), false, text);
  }
  for (const extra of [{ command: {} }, { skills: [{}] }, { attachments: [{}] }, { contextRefs: [{}] }, { replyTo: {} }, { task: {} }]) {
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

test("partner tasks present the current step even when backend disposition is shared", () => {
  const draft = resolveMatterSidebarStatus(creation("draft", 1), "");
  const blocked = resolveMatterSidebarStatus(creation("blocked", 1), "");
  const saved = resolveMatterSidebarStatus(creation("saved", 2, "completed", "closed"), "");
  assert.notEqual(draft.statusLabel, blocked.statusLabel);
  assert.equal(draft.railTag.tone, "warn");
  assert.equal(saved.statusTone, "done");
  assert.equal(saved.railTag, null);
});

test("partner creation stays in the normal task shell, reply and pinned composer", () => {
  const workspace = readFileSync(new URL("./AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  const view = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(workspace, /pp-partner-task-thread/);
  assert.match(workspace, /<MatterXrayView\s[^>]*headerLeading=[\s\S]*rootReplyCard=\{creationTask && \(\s*<PartnerCreationCard/);
  assert.match(view, /className="pp-assistant-body">\s*\{rootReplyCard \?\? <AgentMarkdown/);
  assert.match(view, /className="pp-task-thread-composer"[\s\S]*<IsolatedAgentComposer/);
});

test("one standard root turn survives progress, name edits and confirmation, with normal follow-ups below", () => {
  for (const [phase, status] of [["generating", "running"], ["draft", "completed"], ["cancelled", "stopped"], ["saved", "completed"]]) {
    const matter = creation(phase, 6);
    Object.assign(matter.task, { createdAt: 10, updatedAt: 80, finishedAt: status === "running" ? undefined : 40, status });
    matter.task.partnerCreation.instructions = [{ id: "change", text: "名字改成小飞", at: 40 }];
    const timeline = phase === "saved" ? [
      { id: "next", kind: "mail", subKind: "boss_instruction", at: 60, body: "把这句话改写为两条待办" },
      { id: "answer", kind: "followup", subKind: "followup_completed", at: 75, body: "第一条" },
    ] : [];
    const { entries } = buildMatterThreadModel({ matter, timeline });
    assert.deepEqual(entries.map(e => e.id), ["change", "root-report", ...timeline.map(e => e.id)]);
    assert.equal(classifyMatterTimelineItem(entries[0].item, { timeline, rootTaskId: "setup" }).kind, "user_bubble");
    assert.equal(entries[1].kind, "root_report");
    assert.equal(isPartnerSetupPending(matter), phase !== "saved");
  }
  const reopened = creation("saved", 8, "running", "in_progress");
  assert.equal(resolveMatterSidebarStatus(reopened, "推进中").statusTone, "busy");
  const normal = { ...reopened, task: { ...reopened.task, partnerCreation: undefined, status: "running" } };
  assert.deepEqual(buildMatterThreadModel({ matter: normal, timeline: [] }).entries.map(e => e.kind), ["root_interim"]);
});
