import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SignalFlowStore } from "./signal-flow-store.ts";
import { StagedActionExecutor } from "./staged-action-executor.ts";
import { StagedActionStore } from "./staged-action-store.ts";

test("StagedActionExecutor: ordered batch execution, {{prUrl}} chaining, self-echo recording, and auto-close", async () => {
  const db = new DatabaseSync(":memory:");
  const flowStore = new SignalFlowStore(db);
  const stagedStore = new StagedActionStore(db);
  flowStore.initialize();
  stagedStore.initialize();

  const entity = flowStore.upsertEntityState({
    sourceId: "flow_1",
    entityKey: "feishu:bitable:app1:tbl1:rec1",
    flowId: "flow_1",
    fingerprint: "old_fp",
    status: "active",
    linkedTargetKind: "matter",
    linkedTargetId: "matter_42",
  });
  assert.equal(entity.status, "active");

  const callOrder = [];
  let updatedFields = null;
  let repliedText = "";
  let closedMatterId = null;

  const executor = new StagedActionExecutor({
    store: stagedStore,
    signalStore: flowStore,
    applyWorkspaceDraft: async () => ({ ok: true }),
    createWorkspacePr: async ({ title }) => {
      callOrder.push("git_create_pr");
      return { branchName: "fix/issue-1", prUrl: "https://github.com/org/repo/pull/88", prNumber: 88, title };
    },
    updateFeishuBitableRecord: async ({ fields }) => {
      callOrder.push("feishu_bitable_update");
      updatedFields = fields;
      return { ok: true, fields, recordUrl: "https://ex.feishu.cn/base/app1?record=rec1" };
    },
    createFeishuBitableRecord: async () => ({ ok: true }),
    createFeishuDocComment: async () => ({ ok: true }),
    sendConnectorReply: async ({ text }) => {
      callOrder.push("connector_reply");
      repliedText = text;
      return { ok: true, externalMessageId: "om_999" };
    },
    commentGitHubIssue: async () => ({ ok: true }),
    writeProjectWiki: async () => ({ ok: true }),
    runMicroTool: async () => ({ output: {}, outputText: "ok" }),
    closeMatter: async (id) => { closedMatterId = id; },
    getMatterSummaryText: () => "已修复弱网超时并补齐单测",
  });

  // Intentionally create out of order (reply first, feishu second, PR third) -> default orderIndex must execute PR -> Feishu -> Reply!
  const actReply = stagedStore.create({
    matterId: "matter_42",
    actionType: "connector_reply",
    title: "回复飞书群",
    params: { externalChatId: "oc_1", text: "已修复：{{summary}}，PR：{{prUrl}}" },
  });
  const actFeishu = stagedStore.create({
    matterId: "matter_42",
    signalSourceId: "flow_1",
    signalEntityKey: "feishu:bitable:app1:tbl1:rec1",
    actionType: "feishu_bitable_update",
    title: "回写飞书表格",
    params: {
      urlOrToken: "https://ex.feishu.cn/base/app1",
      tableId: "tbl1",
      recordId: "rec1",
      fields: { 状态: "待验证", PR链接: "{{prUrl}}", 修复说明: "{{summary}}" },
    },
  });
  const actPr = stagedStore.create({
    matterId: "matter_42",
    actionType: "git_create_pr",
    title: "提交 PR",
    params: { branchName: "fix/issue-1", title: "fix: weak network timeout" },
  });
  const actUnchecked = stagedStore.create({
    matterId: "matter_42",
    actionType: "feishu_doc_comment",
    title: "可选文档评论（用户取消勾选）",
    params: { urlOrToken: "https://ex.feishu.cn/docx/d1", content: "ignored" },
    selected: false,
  });

  const batch = await executor.executeBatch({
    matterId: "matter_42",
    closeMatterOnSuccess: true,
  });

  assert.equal(batch.executedCount, 3);
  assert.equal(batch.failedCount, 0);
  assert.equal(batch.skippedCount, 1);
  assert.equal(batch.matterClosed, true);
  assert.deepEqual(callOrder, ["git_create_pr", "feishu_bitable_update", "connector_reply"]);
  assert.equal(updatedFields.PR链接, "https://github.com/org/repo/pull/88");
  assert.equal(updatedFields.修复说明, "已修复弱网超时并补齐单测");
  assert.equal(repliedText, "已修复：已修复弱网超时并补齐单测，PR：https://github.com/org/repo/pull/88");
  assert.equal(closedMatterId, "matter_42");

  // Self-write fingerprint & completed entity status recorded automatically
  const updatedEntity = flowStore.getEntityState("flow_1", "feishu:bitable:app1:tbl1:rec1");
  assert.equal(updatedEntity?.status, "completed");
  assert.ok(updatedEntity?.lastSelfWriteFingerprint);

  // Unchecked action stayed staged
  assert.equal(stagedStore.get(actUnchecked.id)?.status, "staged");
  assert.equal(stagedStore.get(actPr.id)?.status, "executed");
  assert.equal(stagedStore.get(actFeishu.id)?.status, "executed");
  assert.equal(stagedStore.get(actReply.id)?.status, "executed");
});

test("StagedActionExecutor: partial failure keeps Matter open and supports inline edit + single retry", async () => {
  const db = new DatabaseSync(":memory:");
  const stagedStore = new StagedActionStore(db);
  stagedStore.initialize();

  let shouldFail = true;
  let closed = false;

  const executor = new StagedActionExecutor({
    store: stagedStore,
    applyWorkspaceDraft: async () => ({ ok: true }),
    createWorkspacePr: async () => ({ branchName: "b", prUrl: "https://github.com/a/b/pull/1" }),
    updateFeishuBitableRecord: async ({ fields }) => {
      if (shouldFail) return { ok: false, error: "缺少 bitable:app 写入权限" };
      return { ok: true, fields };
    },
    createFeishuBitableRecord: async () => ({ ok: true }),
    createFeishuDocComment: async () => ({ ok: true }),
    sendConnectorReply: async () => ({ ok: true }),
    commentGitHubIssue: async () => ({ ok: true }),
    writeProjectWiki: async () => ({ ok: true }),
    runMicroTool: async () => ({ output: {}, outputText: "ok" }),
    closeMatter: async () => { closed = true; },
  });

  const a1 = stagedStore.create({
    matterId: "m_fail",
    actionType: "git_create_pr",
    title: "建 PR",
    params: { branchName: "fix/a" },
  });
  const a2 = stagedStore.create({
    matterId: "m_fail",
    actionType: "feishu_bitable_update",
    title: "改飞书状态",
    params: { urlOrToken: "app1", recordId: "r1", fields: { 状态: "已修" } },
  });

  const first = await executor.executeBatch({ matterId: "m_fail", closeMatterOnSuccess: true });
  assert.equal(first.executedCount, 1);
  assert.equal(first.failedCount, 1);
  assert.equal(closed, false);
  assert.equal(stagedStore.get(a1.id)?.status, "executed");
  assert.equal(stagedStore.get(a2.id)?.status, "failed");
  assert.match(stagedStore.get(a2.id)?.error ?? "", /bitable:app/);

  // User edits params and retries single failed action
  shouldFail = false;
  stagedStore.update(a2.id, { params: { urlOrToken: "app1", recordId: "r1", fields: { 状态: "待验证" } } });
  const retry = await executor.executeSingle(a2.id);
  assert.equal(retry.ok, true);
  assert.equal(stagedStore.get(a2.id)?.status, "executed");
});

test("StagedActionStore: supports per-item cancel and selective cancelMany without affecting executed or unselected actions", () => {
  const db = new DatabaseSync(":memory:");
  const stagedStore = new StagedActionStore(db);
  stagedStore.initialize();

  const p1 = stagedStore.create({
    matterId: "m_stack",
    actionType: "project_wiki_write",
    title: "提案 1",
    params: { projectId: "p1", relativePath: "wiki/runbook.md", content: "# 1" },
  });
  const p2 = stagedStore.create({
    matterId: "m_stack",
    actionType: "project_wiki_write",
    title: "提案 2",
    params: { projectId: "p1", relativePath: "wiki/runbook.md", content: "# 2" },
  });
  const p3 = stagedStore.create({
    matterId: "m_stack",
    actionType: "project_wiki_write",
    title: "提案 3",
    params: { projectId: "p1", relativePath: "wiki/runbook.md", content: "# 3" },
  });

  // Mark p1 executed, reject only p2, keep p3 staged
  stagedStore.setStatus(p1.id, "executed", { result: { ok: true } });
  const cancelled = stagedStore.cancel(p2.id);
  assert.equal(cancelled?.status, "cancelled");
  assert.equal(stagedStore.get(p1.id)?.status, "executed");
  assert.equal(stagedStore.get(p3.id)?.status, "staged");

  // cancelMany ignores already-executed and already-cancelled items, cancelling only p3
  const count = stagedStore.cancelMany([p1.id, p2.id, p3.id]);
  assert.equal(count, 1);
  assert.equal(stagedStore.get(p1.id)?.status, "executed");
  assert.equal(stagedStore.get(p2.id)?.status, "cancelled");
  assert.equal(stagedStore.get(p3.id)?.status, "cancelled");
});
