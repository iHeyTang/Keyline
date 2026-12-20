import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { tryDraftSignalFlowLocally } from "./automation-draft.ts";
import {
  SignalFlowEngine,
  classifySignalDedup,
  computeSignalFingerprint,
  evaluateSignalFilter,
  interpolateSignalParams,
} from "./signal-flow-engine.ts";
import { SignalFlowStore } from "./signal-flow-store.ts";
import { StagedActionStore } from "./staged-action-store.ts";

function makeStores() {
  const db = new DatabaseSync(":memory:");
  const flowStore = new SignalFlowStore(db);
  const stagedStore = new StagedActionStore(db);
  flowStore.initialize();
  stagedStore.initialize();
  return { db, flowStore, stagedStore };
}

test("SignalFlowEngine: Feishu Bitable seeding, field filter, wake-on-update, self-echo & ignore suppression", async () => {
  const { flowStore, stagedStore } = makeStores();
  let mockRecords = [
    { recordId: "rec_old", fields: { 标题: "旧历史问题", 状态: "待排查", 模块: "客户端" }, recordUrl: "https://ex.feishu.cn/base/app1?table=tbl1&record=rec_old" },
  ];
  const createdMatters = [];
  const wokenMatters = [];
  const activeMatterIds = new Set();

  const engine = new SignalFlowEngine({
    store: flowStore,
    listFeishuBitableRecords: async () => ({
      ok: true,
      endpointId: "ep_fs",
      appId: "cli_1",
      identityUsed: "user",
      appToken: "app1",
      tableId: "tbl1",
      tableName: "缺陷表",
      title: "产品缺陷台账",
      url: "https://ex.feishu.cn/base/app1?table=tbl1",
      hasMore: false,
      records: mockRecords,
    }),
    runMicroTool: async () => ({ output: null, outputText: "" }),
    countActiveFlowMatters: () => activeMatterIds.size,
    isMatterActiveOrWaiting: (id) => activeMatterIds.has(id),
    createMatter: async (p) => {
      const taskId = `matter_${createdMatters.length + 1}`;
      createdMatters.push({ ...p, taskId });
      activeMatterIds.add(taskId);
      return { taskId, title: p.title };
    },
    wakeMatter: async (p) => {
      wokenMatters.push(p);
    },
    writeKnowledge: async () => ({ summary: "ok" }),
    stageAction: (input) => stagedStore.create(input),
    executeActionImmediately: async (input) => ({ ok: true, actionId: stagedStore.create(input).id }),
  });

  const flow = flowStore.upsertFlow({
    title: "飞书缺陷排查流",
    source: {
      kind: "feishu_bitable",
      urlOrToken: "https://ex.feishu.cn/base/app1?table=tbl1",
      seedExisting: true,
    },
    filter: {
      fieldPredicates: [{ field: "状态", op: "eq", value: "待排查" }],
    },
    governor: {
      dedupMode: "on_change_update_linked",
      maxConcurrentActive: 2,
      maxDispatchPerRun: 5,
    },
    target: {
      kind: "wake_or_create_matter",
      autonomyLevel: "L2_isolated_work",
      projectRouteRules: [{ field: "模块", equals: "客户端", projectId: "proj_client", agentId: "agent_dev" }],
    },
    effectPolicy: {
      defaultWriteMode: "stage_for_review",
    },
  });

  // 1. First poll seeds historical record without firing a Matter
  const poll1 = await engine.pollFlowNow(flow.id);
  assert.equal(poll1.ok, true);
  assert.equal(poll1.seeded, true);
  assert.equal(poll1.dispatched, 0);
  assert.equal(createdMatters.length, 0);

  // 2. Add 1 matching new record and 1 non-matching record
  mockRecords = [
    ...mockRecords,
    { recordId: "rec_new1", fields: { 标题: "云同步偶发超时", 状态: "待排查", 模块: "客户端" }, recordUrl: "https://ex.feishu.cn/base/app1?table=tbl1&record=rec_new1" },
    { recordId: "rec_done", fields: { 标题: "已关闭问题", 状态: "已完成", 模块: "客户端" }, recordUrl: "https://ex.feishu.cn/base/app1?table=tbl1&record=rec_done" },
  ];

  // Dry-run before polling must NOT mutate state or create matters
  const dry = await engine.dryRunFlow(flow.id, 5);
  assert.equal(dry.ok, true);
  assert.equal(dry.totalFetched, 3);
  assert.equal(dry.matchedCount, 2);
  assert.equal(dry.wouldDispatchCount, 1); // rec_old was seeded with matching fingerprint -> skipped, rec_new1 -> would dispatch
  assert.equal(createdMatters.length, 0);

  // Real poll dispatches ONLY rec_new1 with dynamic project routing
  const poll2 = await engine.pollFlowNow(flow.id);
  assert.equal(poll2.dispatched, 1);
  assert.equal(createdMatters.length, 1);
  assert.equal(createdMatters[0].projectId, "proj_client");
  assert.equal(createdMatters[0].ownerAgentId, "agent_dev");

  // 3. Polling again with unchanged content skips (0 duplicates)
  const poll3 = await engine.pollFlowNow(flow.id);
  assert.equal(poll3.dispatched, 0);
  assert.equal(poll3.updatedLinked, 0);
  assert.equal(createdMatters.length, 1);

  // 4. Reporter appends extra repro steps to rec_new1 -> wakes existing Matter instead of duplicating!
  mockRecords[1] = {
    ...mockRecords[1],
    fields: { 标题: "云同步偶发超时", 状态: "待排查", 模块: "客户端", 补充说明: "仅在弱网切 Wi-Fi 时复现" },
  };
  const poll4 = await engine.pollFlowNow(flow.id);
  assert.equal(poll4.dispatched, 0);
  assert.equal(poll4.updatedLinked, 1);
  assert.equal(createdMatters.length, 1);
  assert.equal(wokenMatters.length, 1);
  assert.equal(wokenMatters[0].matterId, "matter_1");

  // 5. Self-echo guard: Keyline writes back to rec_new1 -> fingerprint recorded -> next poll does NOT re-wake!
  const selfUpdatedFields = { 标题: "云同步偶发超时", 状态: "待排查", 模块: "客户端", 处理备注: "Keyline 回写" };
  flowStore.recordSelfWrite(flow.id, "feishu:bitable:app1:tbl1:rec_new1", computeSignalFingerprint(selfUpdatedFields));
  mockRecords[1] = { ...mockRecords[1], fields: selfUpdatedFields };
  const poll5 = await engine.pollFlowNow(flow.id);
  assert.equal(poll5.dispatched, 0);
  assert.equal(poll5.updatedLinked, 0);
  assert.equal(wokenMatters.length, 1);

  // 6. Ignore suppression: mark rec_new1 ignored -> even new human edits never trigger again
  flowStore.setEntityStatus(flow.id, "feishu:bitable:app1:tbl1:rec_new1", "ignored");
  mockRecords[1] = { ...mockRecords[1], fields: { 标题: "云同步偶发超时", 状态: "待排查", 模块: "客户端", 补充说明: "再次编辑" } };
  const poll6 = await engine.pollFlowNow(flow.id);
  assert.equal(poll6.dispatched, 0);
  assert.equal(poll6.updatedLinked, 0);
});

test("SignalFlowEngine: Anti-storm concurrency governor queues excess items and drains when slots free", async () => {
  const { flowStore, stagedStore } = makeStores();
  const activeMatterIds = new Set();
  const created = [];

  const engine = new SignalFlowEngine({
    store: flowStore,
    listFeishuBitableRecords: async () => ({ ok: false, guidance: { reason: "not_connected", missingScopes: [], recommendedScopes: [], canStartUserOAuth: false, message: "", nextSteps: [] } }),
    runMicroTool: async () => ({
      output: {
        items: [
          { entityKey: "k1", title: "工单 1", payload: { p: 1 } },
          { entityKey: "k2", title: "工单 2", payload: { p: 2 } },
          { entityKey: "k3", title: "工单 3", payload: { p: 3 } },
        ],
      },
      outputText: "3 items",
    }),
    countActiveFlowMatters: () => activeMatterIds.size,
    isMatterActiveOrWaiting: (id) => activeMatterIds.has(id),
    createMatter: async (p) => {
      const taskId = `m_${created.length + 1}`;
      created.push(p.title);
      activeMatterIds.add(taskId);
      return { taskId, title: p.title };
    },
    wakeMatter: async () => {},
    writeKnowledge: async () => ({ summary: "ok" }),
    stageAction: (input) => stagedStore.create(input),
    executeActionImmediately: async (input) => ({ ok: true, actionId: stagedStore.create(input).id }),
  });

  const flow = flowStore.upsertFlow({
    title: "小工具轮询限流测试",
    source: { kind: "micro_tool", toolId: "tool_poller", seedExisting: false },
    governor: { maxConcurrentActive: 2, maxDispatchPerRun: 5 },
    target: { kind: "create_matter" },
  });

  const p1 = await engine.pollFlowNow(flow.id);
  assert.equal(p1.dispatched, 2);
  assert.equal(p1.queued, 1);
  assert.deepEqual(created, ["工单 1", "工单 2"]);
  assert.equal(flowStore.getEntityState(flow.id, "k3")?.status, "queued");

  // Complete one Matter -> next poll automatically drains k3!
  activeMatterIds.delete("m_1");
  const p2 = await engine.pollFlowNow(flow.id);
  assert.equal(p2.dispatched, 1);
  assert.deepEqual(created, ["工单 1", "工单 2", "工单 3"]);
});

test("SignalFlowEngine: Non-preset emergent flows (0-Token Micro-Tool & Connector Push -> Staged Action, zero Matters)", async () => {
  const { flowStore, stagedStore } = makeStores();
  const toolCalls = [];
  let mattersCreated = 0;

  const engine = new SignalFlowEngine({
    store: flowStore,
    listFeishuBitableRecords: async () => ({ ok: false, guidance: { reason: "not_connected", missingScopes: [], recommendedScopes: [], canStartUserOAuth: false, message: "", nextSteps: [] } }),
    runMicroTool: async ({ toolId, input }) => {
      toolCalls.push({ toolId, input });
      return { output: { saved: true }, outputText: "记账成功" };
    },
    countActiveFlowMatters: () => 0,
    isMatterActiveOrWaiting: () => false,
    createMatter: async () => {
      mattersCreated += 1;
      return { taskId: "m", title: "m" };
    },
    wakeMatter: async () => {},
    writeKnowledge: async () => ({ summary: "ok" }),
    stageAction: (input) => stagedStore.create(input),
    executeActionImmediately: async (input) => ({ ok: true, actionId: stagedStore.create(input).id }),
  });

  // Flow A: Connector push (non-@mention message) -> 0-Token expense micro-tool
  flowStore.upsertFlow({
    title: "微信账单 0-Token 自动记账",
    source: { kind: "connector_event", platform: "wechat", includeNonMention: true },
    filter: { textPattern: "消费|支出|¥" },
    target: { kind: "run_micro_tool", toolId: "tool_expense_ledger" },
  });

  // Flow B: Webhook -> stage an external action directly (zero Matters)
  flowStore.upsertFlow({
    title: "告警回调暂存群通知",
    source: { kind: "webhook", pathSlug: "ops-alert", secretToken: "sec123" },
    target: {
      kind: "execute_action",
      actionType: "connector_reply",
      titleTemplate: "告警回复：{{title}}",
      paramsTemplate: { externalChatId: "oc_ops", text: "检测到告警：{{title}}" },
      stageForReview: true,
    },
  });

  const pushed = await engine.ingestConnectorEvent({
    externalEventId: "ev_1",
    platform: "wechat",
    endpointId: "ep_wx",
    externalChatId: "wx_pay",
    text: "午餐消费 ¥42.50",
    mentionsBotSelf: false,
    timestamp: Date.now(),
  });
  assert.equal(pushed, 1);
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].toolId, "tool_expense_ledger");

  // Webhook wrong secret rejected
  const badHook = await engine.ingestWebhook("ops-alert", { title: "DB CPU 95%" }, "wrong");
  assert.equal(badHook.ok, false);

  // Webhook valid secret creates standalone StagedAction
  const okHook = await engine.ingestWebhook("ops-alert", { id: "alert-9", title: "DB CPU 95%" }, "sec123");
  assert.equal(okHook.ok, true);
  assert.equal(okHook.dispatched, 1);
  const staged = stagedStore.list({ standaloneOnly: true });
  assert.equal(staged.length, 1);
  assert.equal(staged[0].title, "告警回复：DB CPU 95%");
  assert.equal(staged[0].params.text, "检测到告警：DB CPU 95%");
  assert.equal(mattersCreated, 0);
});

test("Pure helpers & NL composer: field predicates, template interpolation, and Feishu Bitable NL draft", () => {
  const sig = {
    id: "s1",
    sourceKind: "feishu_bitable",
    sourceId: "f1",
    entityKey: "ek1",
    fingerprint: "fp1",
    eventType: "created",
    title: "导出崩溃",
    summary: "CSV 含 emoji 时崩溃",
    url: "https://a.feishu.cn/base/app1?table=tbl1&record=rec1",
    payload: { fields: { 状态: "待排查", 优先级: "P0", 分数: 95 } },
    originRef: { urlOrToken: "https://a.feishu.cn/base/app1", tableId: "tbl1", recordId: "rec1" },
    occurredAt: Date.now(),
  };

  assert.equal(evaluateSignalFilter(sig, {
    fieldPredicates: [
      { field: "状态", op: "eq", value: "待排查" },
      { field: "优先级", op: "in", value: "P0,P1" },
      { field: "分数", op: "gt", value: 80 },
    ],
  }).matched, true);

  assert.equal(evaluateSignalFilter(sig, {
    fieldPredicates: [{ field: "状态", op: "eq", value: "已完成" }],
  }).matched, false);

  const params = interpolateSignalParams(
    { recordId: "{{originRef.recordId}}", fields: { 状态: "待验证", 链接: "{{prUrl}}", 标题: "{{title}}" } },
    { title: sig.title, originRef: sig.originRef },
  );
  assert.equal(params.recordId, "rec1");
  // Deferred runtime placeholder {{prUrl}} is preserved for staged execution!
  assert.equal(params.fields.链接, "{{prUrl}}");
  assert.equal(params.fields.标题, "导出崩溃");

  // NL composer with live Feishu schema hints
  const draft = tryDraftSignalFlowLocally(
    "帮我盯住 https://demo.feishu.cn/base/bas123?table=tbl1 状态为待排查的记录，自动修复提 PR 并把状态改为待验收",
    {
      agents: [],
      projects: [{ id: "p1", name: "Keyline" }],
      playbooks: [],
      connectors: [],
      externalChannelLinks: [],
      feishuBitableSchema: {
        urlOrToken: "https://demo.feishu.cn/base/bas123?table=tbl1",
        title: "线上缺陷表",
        tableId: "tbl1",
        fields: [{ fieldName: "问题状态" }, { fieldName: "处理说明" }],
      },
    },
  );
  assert.ok(draft);
  assert.equal(draft.kind, "signal_flow");
  assert.equal(draft.signalFlow?.source.kind, "feishu_bitable");
  assert.equal(draft.signalFlow?.filter?.fieldPredicates?.[0]?.field, "问题状态");
  assert.equal(draft.signalFlow?.filter?.fieldPredicates?.[0]?.value, "待排查");
  assert.equal(draft.signalFlow?.effectPolicy?.stagedActionTemplates?.length, 2);
  assert.equal(draft.signalFlow?.effectPolicy?.stagedActionTemplates?.[0]?.actionType, "git_create_pr");
  assert.equal(draft.signalFlow?.effectPolicy?.stagedActionTemplates?.[1]?.actionType, "feishu_bitable_update");

  // Dedup helper sanity
  assert.equal(classifySignalDedup({ signal: sig, existing: undefined, dedupMode: "once_per_entity", cooldownSec: 0 }).action, "new");
});

test("SignalFlowEngine: Free-form natural language promptTemplate auto-attaches live trigger context & action_stage guidance", async () => {
  const { flowStore, stagedStore } = makeStores();
  const created = [];
  const engine = new SignalFlowEngine({
    store: flowStore,
    listFeishuBitableRecords: async () => ({
      ok: true,
      endpointId: "ep_fs",
      appId: "cli_1",
      identityUsed: "user",
      appToken: "app1",
      tableId: "tbl1",
      tableName: "反馈表",
      title: "客户反馈",
      url: "https://ex.feishu.cn/base/app1?table=tbl1",
      hasMore: false,
      records: [
        { recordId: "rec_42", fields: { 标题: "登录白屏", 优先级: "P0" }, recordUrl: "https://ex.feishu.cn/base/app1?table=tbl1&record=rec_42" },
      ],
    }),
    runMicroTool: async () => ({ output: null, outputText: "" }),
    countActiveFlowMatters: () => 0,
    isMatterActiveOrWaiting: () => false,
    createMatter: async (p) => {
      created.push(p);
      return { taskId: "m_42", title: p.title };
    },
    wakeMatter: async () => {},
    writeKnowledge: async () => ({ summary: "ok" }),
    stageAction: (input) => stagedStore.create(input),
    executeActionImmediately: async (input) => ({ ok: true, actionId: stagedStore.create(input).id }),
  });

  const flow = flowStore.upsertFlow({
    title: "客户反馈自动修复",
    source: { kind: "feishu_bitable", urlOrToken: "https://ex.feishu.cn/base/app1?table=tbl1", seedExisting: false },
    target: {
      kind: "wake_or_create_matter",
      promptTemplate: "帮我查清楚这个问题的根因并写好修复方案，最后更新表格状态等我确认。",
    },
    effectPolicy: { defaultWriteMode: "stage_for_review" },
  });

  const res = await engine.pollFlowNow(flow.id);
  assert.equal(res.dispatched, 1);
  assert.equal(created.length, 1);
  // Natural language instruction stays front and center, live payload & originRef auto-attached, no stiff L2 label!
  assert.match(created[0].text, /^帮我查清楚这个问题的根因并写好修复方案/);
  assert.match(created[0].text, /登录白屏/);
  assert.match(created[0].text, /rec_42/);
  assert.match(created[0].text, /action_stage/);
  assert.doesNotMatch(created[0].text, /自主等级 L2/);
});
