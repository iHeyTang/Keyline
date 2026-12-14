import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyMatterLedgerPatch,
  buildLedgerDecisionFromApproval,
  extractInlineLedgerPatch,
  extractLedgerSignalsFromText,
  formatWorkingLedgerPromptBlock,
  hydrateMatterWorkingLedgerFromHistory,
  reconcileLedgerAfterTurn,
  summarizeMatterWorkingLedger,
} from "./matter-ledger.ts";
import { stripAgentDirectives } from "./text-sanitize.ts";
import { AgentStore } from "./store.ts";

const APP_STORE_REJECTION_TABLE = [
  "整个拒审任务已经提交了 3 个 MR，涉及 Glow 和 iOS 两个仓库。上一轮说「只改 iOS」，指的是第 2 项里的畅聊授权弹层。",
  "",
  "| 审核项 | 改了什么 | 进度 |",
  "| --- | --- | --- |",
  "| 1. 应用预览 | 在 iOS App 内的 Glow 项目页关闭「运营 → 在移动端使用」，旧链接也进不去。普通网页预览仍可用。 | [Glow !2613](https://gitlab.example.com/team/glow/-/merge_requests/2613) |",
  "| 2. AI 隐私 | iOS 原生畅聊在首次向相应服务商转写音频前征求同意。 | [iOS 草稿 !30](https://gitlab.example.com/team/superun-ios/-/merge_requests/30)。聊天、附件、AI 整理、实时纪要和隐私声明待处理。 |",
  "| 3. 兑换码和礼品卡 | 关闭 iOS App 内的购买、领取和兑换入口，覆盖原生页面、内嵌 Glow 页面和旧链接。 | [Glow !2613](https://gitlab.example.com/team/glow/-/merge_requests/2613) · [iOS !28](https://gitlab.example.com/team/superun-ios/-/merge_requests/28) |",
  "| 4. 被判为测试版 | 按你之前的要求暂缓。 | 暂未改动 |",
  "| 5. 审核员找不到内购 | 按你之前的要求暂缓。 | 暂未改动 |",
  "",
  "刚核对了远端，三个 MR 都还没合入目标分支。",
].join("\n");

test("extractLedgerSignalsFromText parses multi-repo status tables, MR statuses, and deferrals", () => {
  const patch = extractLedgerSignalsFromText(APP_STORE_REJECTION_TABLE, { sourceTaskId: "turn-4" });
  assert.ok(patch, "expected extracted patch");
  assert.equal(patch.upsertItems?.length, 5);
  assert.equal(patch.upsertDeliverables?.length, 3);
  assert.equal(patch.addDecisions?.length, 2);

  const byTitle = new Map(patch.upsertItems.map((i) => [i.title, i]));
  assert.equal(byTitle.get("1. 应用预览")?.status, "done");
  assert.equal(byTitle.get("2. AI 隐私")?.status, "partial");
  assert.equal(byTitle.get("3. 兑换码和礼品卡")?.status, "done");
  assert.equal(byTitle.get("4. 被判为测试版")?.status, "deferred");
  assert.equal(byTitle.get("5. 审核员找不到内购")?.status, "deferred");

  const delByLabel = new Map(patch.upsertDeliverables.map((d) => [d.label, d]));
  assert.equal(delByLabel.get("Glow !2613")?.status, "open");
  assert.equal(delByLabel.get("Glow !2613")?.verified, true);
  assert.equal(delByLabel.get("iOS 草稿 !30")?.status, "draft");
  assert.equal(delByLabel.get("iOS 草稿 !30")?.verified, true);
  assert.equal(delByLabel.get("iOS !28")?.status, "open");
  assert.equal(delByLabel.get("Glow !2613")?.itemIds?.length, 2, "Glow !2613 should link to both item 1 and item 3");
});

test("applyMatterLedgerPatch merges items by normalized title, upgrades MR statuses, and respects user overrides", () => {
  const initialPatch = extractLedgerSignalsFromText(APP_STORE_REJECTION_TABLE, { sourceTaskId: "turn-1" });
  assert.ok(initialPatch);
  const step1 = applyMatterLedgerPatch(undefined, initialPatch, {
    source: "auto",
    sourceTaskId: "turn-1",
    now: 1_000,
  });
  assert.equal(step1.changed, true);
  assert.equal(step1.ledger.items.length, 5);
  assert.equal(step1.ledger.deliverables.length, 3);
  assert.equal(step1.ledger.turnDeltas.length, 1);

  // Agent updates item 2 without number prefix and promotes iOS !30 from draft to merged
  const step2 = applyMatterLedgerPatch(
    step1.ledger,
    {
      activeFocusItemId: "AI 隐私",
      upsertItems: [
        {
          title: "AI 隐私",
          status: "done",
          summary: "畅聊、聊天、附件、AI 整理和隐私声明均已补齐",
        },
      ],
      upsertDeliverables: [
        {
          kind: "mr",
          label: "iOS !30",
          scope: "superun-ios",
          href: "https://gitlab.example.com/team/superun-ios/-/merge_requests/30",
          status: "merged",
          verified: true,
        },
      ],
      deltaSummary: "完成「2. AI 隐私」并合入 iOS !30",
    },
    { source: "agent", sourceTaskId: "turn-2", now: 2_000 },
  );

  assert.equal(step2.ledger.items.length, 5, "should merge rather than duplicate AI 隐私");
  assert.equal(step2.ledger.deliverables.length, 3, "should merge iOS !30 with iOS 草稿 !30 by MR URL");
  const aiItem = step2.ledger.items.find((i) => i.title.includes("AI 隐私"));
  assert.equal(aiItem?.status, "done");
  assert.equal(step2.ledger.activeFocusItemId, aiItem?.id);
  const mr30 = step2.ledger.deliverables.find((d) => d.href?.endsWith("/merge_requests/30"));
  assert.equal(mr30?.status, "merged");
  assert.equal(step2.ledger.turnDeltas.length, 2);

  // User explicitly marks item 4 as in_progress; subsequent auto-extract should not revert user's status
  const item4 = step2.ledger.items.find((i) => i.title.includes("测试版"));
  assert.ok(item4);
  const step3 = applyMatterLedgerPatch(
    step2.ledger,
    { upsertItems: [{ id: item4.id, title: item4.title, status: "in_progress" }] },
    { source: "user", now: 3_000 },
  );
  const step4 = applyMatterLedgerPatch(
    step3.ledger,
    { upsertItems: [{ title: "4. 被判为测试版", status: "deferred" }] },
    { source: "auto", sourceTaskId: "turn-3", now: 4_000 },
  );
  assert.equal(
    step4.ledger.items.find((i) => i.id === item4.id)?.status,
    "in_progress",
    "auto-reconcile must preserve explicit user status edits",
  );
});

test("inline keyline-ledger block is parsed cleanly and stripped from visible markdown", () => {
  const raw = [
    "已完成畅聊授权弹层。",
    "",
    "```keyline-ledger",
    JSON.stringify({
      activeFocusItemId: "ai-privacy",
      upsertItems: [{ id: "ai-privacy", title: "2. AI 隐私", status: "partial", summary: "畅聊已改，其他入口待补" }],
      deltaSummary: "推进「2. AI 隐私」畅聊授权弹层",
    }),
    "```",
  ].join("\n");

  const extracted = extractInlineLedgerPatch(raw);
  assert.ok(extracted.patch);
  assert.equal(extracted.patch.upsertItems?.[0]?.id, "ai-privacy");
  assert.equal(extracted.cleanText, "已完成畅聊授权弹层。");
  assert.equal(stripAgentDirectives(raw), "已完成畅聊授权弹层。");
});

test("reconcileLedgerAfterTurn does NOT blindly scrape Markdown tables or prose MR mentions", () => {
  const reconciled = reconcileLedgerAfterTurn({
    resultText: APP_STORE_REJECTION_TABLE,
    sourceTaskId: "turn-4",
    now: 5_000,
  });
  assert.equal(reconciled.changed, false);
  assert.equal(reconciled.ledger, undefined, "plain Markdown tables must not be auto-scraped into the overview");
});

test("formatWorkingLedgerPromptBlock produces read-only overview summary without pushing execution agents to self-update", () => {
  const applied = applyMatterLedgerPatch(
    undefined,
    {
      goalSummary: "推进 App Store 拒审整改",
      upsertItems: [
        { id: "item-1", title: "1. 应用预览", status: "done", deliverableIds: ["d1"] },
        { id: "item-2", title: "2. AI 隐私", status: "partial", deliverableIds: ["d2"] },
        { id: "item-3", title: "3. 兑换码和礼品卡", status: "done", deliverableIds: ["d1", "d3"] },
        { id: "item-4", title: "4. 被判为测试版", status: "deferred" },
        { id: "item-5", title: "5. 审核员找不到内购", status: "deferred" },
      ],
      upsertDeliverables: [
        { id: "d1", kind: "mr", label: "Glow !2613", status: "open" },
        { id: "d2", kind: "mr", label: "iOS 草稿 !30", status: "draft" },
        { id: "d3", kind: "mr", label: "iOS !28", status: "open" },
      ],
    },
    { source: "auto", sourceTaskId: "turn-4", now: 5_000 },
  );
  const stats = summarizeMatterWorkingLedger(applied.ledger);
  assert.equal(stats.totalItems, 5);
  assert.equal(stats.doneCount, 2);
  assert.equal(stats.partialCount, 1);
  assert.equal(stats.deferredCount, 2);
  assert.equal(stats.openDeliverableCount, 3);
  assert.equal(stats.draftDeliverableCount, 1);

  const promptBlock = formatWorkingLedgerPromptBlock(applied.ledger, "App Store 拒审整改");
  assert.ok(promptBlock);
  assert.match(promptBlock, /当前任务概览（只读进度参考/);
  assert.match(promptBlock, /Glow !2613/);
  assert.match(promptBlock, /iOS 草稿 !30/);
  assert.doesNotMatch(promptBlock, /共享账本维护要求/);
});

test("AgentStore keeps legacy uncurated matters clean without regex scraping and persists curated ledgers", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ledger-test-"));
  const store = new AgentStore(dir);
  try {
    const channelId = "channel:general";
    const owner = store.workspace.getSecretaryAgent();
    const matter = store.createBackgroundTask({
      requestId: "req-matter-1",
      title: "App Store 拒审整改",
      text: "处理 5 条拒审意见",
      channelId,
      assigneeAgentId: owner.id,
      ownerAgentId: owner.id,
      taskKind: "matter",
    });

    // Simulate a followup turn containing a Markdown table (must NOT be auto-scraped by regex)
    const followup = store.createBackgroundTask({
      requestId: "req-followup-1",
      title: "核对全部改动",
      text: "那上面的那些呢，这整个任务都只有这一个改动？",
      channelId,
      assigneeAgentId: owner.id,
      parentTaskId: matter.id,
      rootTaskId: matter.id,
      taskKind: "followup",
    });
    const run = store.begin(
      {
        requestId: "run-followup-1",
        text: "那上面的那些呢",
        channelId,
        agentId: owner.id,
        connection: { provider: "compatible", model: "test", baseUrl: "", apiKey: null },
      },
      "那上面的那些呢",
      followup.id,
    );
    store.saveAssistant(run.id, run.assistantId, APP_STORE_REJECTION_TABLE);
    store.finish(run.id, "completed");

    // 1. Reading getMatterXray does NOT auto-hydrate regex-scraped ledgers
    const xray1 = store.getMatterXray(matter.id);
    assert.equal(xray1.matter.workingLedger, undefined, "getMatterXray must not regex-scrape tables into derived ledgers");

    // 2. Saving a curated ledger persists cleanly to SQLite
    const saved = store.saveCuratedMatterWorkingLedger(matter.id, {
      version: 1,
      goalSummary: "推进 App Store 拒审整改",
      items: [
        { id: "item-1", title: "1. 应用预览", status: "done", updatedAt: 100, source: "auto" },
        { id: "item-2", title: "2. AI 隐私", status: "partial", updatedAt: 100, source: "auto" },
      ],
      deliverables: [
        { id: "del-1", kind: "mr", label: "Glow !2613", status: "open", updatedAt: 100, source: "auto" },
      ],
      decisions: [],
      turnDeltas: [],
      curatedBy: { providerName: "Gemini CLI", model: "gemini-2.5-flash", curatedAt: 100 },
      updatedAt: 100,
    });
    assert.equal(saved.ledger?.items.length, 2);

    // 3. Patching one item updates status and preserves persisted state across reload
    const patched = store.patchMatterWorkingLedger(
      matter.id,
      { upsertItems: [{ id: "item-2", title: "2. AI 隐私", status: "done" }] },
      { source: "user" },
    );
    assert.equal(patched.changed, true);
    assert.equal(patched.ledger.derived, undefined);
    assert.equal(patched.ledger.items.find((it) => it.id === "item-2")?.status, "done");

    const xray2 = store.getMatterXray(matter.id);
    assert.equal(xray2.matter.workingLedger?.derived, undefined);
    assert.equal(xray2.matter.workingLedger?.items.find((it) => it.id === "item-2")?.status, "done");
    assert.equal(xray2.matter.workingLedger?.curatedBy?.model, "gemini-2.5-flash");

    // 4. Approval decisions map cleanly (and secret_input is excluded)
    const dec = buildLedgerDecisionFromApproval({
      id: "ap-1",
      channelId,
      rootTaskId: matter.id,
      agentId: owner.id,
      actionKind: "owner_escalation",
      title: "是否先暂缓内购入口改动",
      summary: "等待商务确认",
      status: "approved",
      chosenOptionId: "defer",
      options: [{ id: "defer", label: "先暂缓" }],
      createdAt: 100,
      resolvedAt: 200,
    });
    assert.ok(dec);
    assert.equal(dec.kind, "deferred");
    const secretDec = buildLedgerDecisionFromApproval({
      id: "ap-2",
      channelId,
      rootTaskId: matter.id,
      agentId: owner.id,
      actionKind: "secret_input",
      title: "输入 API Token",
      summary: "blind secret",
      status: "approved",
      createdAt: 100,
      resolvedAt: 200,
    });
    assert.equal(secretDec, null);

    // Transient operational cards (retry, browser takeover, runtime permissions) must NOT pollute decisions
    const retryDec = buildLedgerDecisionFromApproval({
      id: "ap-3",
      channelId,
      rootTaskId: matter.id,
      agentId: owner.id,
      actionKind: "owner_escalation",
      title: "「排查下载失败」执行受阻，待你拍板",
      summary: "重试",
      status: "approved",
      chosenOptionId: "retry_with_note",
      options: [{ id: "retry_with_note", label: "补充要求后重试" }],
      createdAt: 100,
      resolvedAt: 200,
    });
    assert.equal(retryDec, null);

    const takeoverDec = buildLedgerDecisionFromApproval({
      id: "ap-4",
      channelId,
      rootTaskId: matter.id,
      agentId: owner.id,
      actionKind: "browser_takeover",
      title: "网页需要你接管：扫码 / 账号登录",
      summary: "login",
      status: "approved",
      chosenOptionId: "handback",
      options: [{ id: "handback", label: "已完成，交还伙伴继续" }],
      createdAt: 100,
      resolvedAt: 200,
    });
    assert.equal(takeoverDec, null);

    // 5. Simple single-turn Q&A with no tables/MRs stays clean (no empty clutter)
    const simpleMatter = store.createBackgroundTask({
      requestId: "req-simple-1",
      title: "简单问答",
      text: "解释下什么是 Promise",
      channelId,
      assigneeAgentId: owner.id,
      ownerAgentId: owner.id,
      taskKind: "matter",
    });
    const hydratedSimple = hydrateMatterWorkingLedgerFromHistory({
      rootTask: simpleMatter,
      followups: [],
      markDerived: true,
    });
    assert.equal(hydratedSimple, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractLedgerSignalsFromText captures structured triage keyline-card items and MR links", () => {
  const triageReply = [
    "已完成复核，请在下方分类清单中确认：",
    "```keyline-card",
    JSON.stringify({
      type: "triage",
      title: "MR 处置建议",
      groups: [
        { id: "close", label: "建议关闭", tone: "danger", ledgerStatus: "todo" },
        { id: "hold", label: "仍需确认", tone: "warn", ledgerStatus: "blocked" },
      ],
      items: [
        {
          id: "glow-2374",
          group: "close",
          title: "Glow !2374 · 咨询弹窗提前创建空会话",
          reason: "pre 已有等效修复",
          href: "https://gitlab.example.com/team/glow/-/merge_requests/2374",
          linkLabel: "MR !2374",
        },
        {
          id: "ios-16",
          group: "hold",
          title: "iOS !16 · VIP 苹果内购",
          reason: "取决于 VIP 环境是否开放",
        },
      ],
    }),
    "```",
  ].join("\n");

  const signals = extractLedgerSignalsFromText(triageReply, { sourceTaskId: "turn-triage" });
  assert.ok(signals);
  assert.equal(signals.upsertItems?.length, 2);
  assert.equal(signals.upsertItems?.[0]?.status, "todo");
  assert.equal(signals.upsertItems?.[1]?.status, "blocked");
  assert.ok(signals.upsertDeliverables?.some((d) => /2374/.test(d.label) || /2374/.test(d.href ?? "")));
});
