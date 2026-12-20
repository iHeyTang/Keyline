import assert from "node:assert/strict";
import test from "node:test";
import { newestPartnerTask, shouldStartPartnerCreation } from "./partner-creation-navigation.ts";
import { resolveMatterSidebarStatus } from "../shared/matter-disposition.ts";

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
