import assert from "node:assert/strict";
import test from "node:test";
import {
  guardHandoffBriefReadiness,
  normalizeHandoffBriefInput,
} from "./handoff-brief.ts";

test("normalizeHandoffBriefInput defaults missing or invalid readiness to needs_next_step", () => {
  const missing = normalizeHandoffBriefInput({ currentState: "已完成初步复核" }, "agent_tool", 1000);
  assert.ok(missing);
  assert.equal(missing.readiness, "needs_next_step");

  const invalid = normalizeHandoffBriefInput({ currentState: "已完成", readiness: "invalid" }, "agent_tool", 1000);
  assert.ok(invalid);
  assert.equal(invalid.readiness, "needs_next_step");
});

test("guardHandoffBriefReadiness downgrades false ready_to_close when ledger, highlights, risks, or reply indicate open loops", () => {
  const optimisticBrief = {
    currentState: "已逐条复核 14 个个人 MR，建议关 3 个、留 8 个、暂留 3 个。",
    readiness: "ready_to_close",
    highlights: [
      { label: "建议关闭", value: "Glow !2374、Agents !509", status: "done" },
      { label: "仍需确认", value: "Apple 回调切换、VIP 内购范围", status: "pending" },
    ],
    nextActions: [],
    source: "agent_tool",
    generatedAt: 1000,
  };

  // 1. Open deliverables in Working Ledger block false green
  const guardedByLedger = guardHandoffBriefReadiness(
    { ...optimisticBrief, highlights: [] },
    {
      matterPhase: "completed",
      workingLedger: {
        version: 1,
        items: [],
        deliverables: [
          {
            id: "del-1",
            kind: "mr",
            label: "Glow !2374",
            status: "open",
            updatedAt: 1000,
            source: "auto",
          },
        ],
        decisions: [],
        turnDeltas: [],
        updatedAt: 1000,
      },
    },
  );
  assert.equal(guardedByLedger.readiness, "needs_next_step");
  assert.match(guardedByLedger.readinessReason ?? "", /账本未闭环.*1 个外部产出/);

  // 2. Blocked item in Working Ledger escalates to blocked
  const guardedBlocked = guardHandoffBriefReadiness(
    { ...optimisticBrief, highlights: [] },
    {
      matterPhase: "completed",
      workingLedger: {
        version: 1,
        items: [
          {
            id: "item-1",
            title: "iOS 内购范围确认",
            status: "blocked",
            updatedAt: 1000,
            source: "agent",
          },
        ],
        deliverables: [],
        decisions: [],
        turnDeltas: [],
        updatedAt: 1000,
      },
    },
  );
  assert.equal(guardedBlocked.readiness, "blocked");
  assert.match(guardedBlocked.readinessReason ?? "", /1 项阻塞/);

  // 3. Pending highlight contradicts ready_to_close
  const guardedByHighlight = guardHandoffBriefReadiness(optimisticBrief, {
    matterPhase: "completed",
  });
  assert.equal(guardedByHighlight.readiness, "needs_next_step");
  assert.match(guardedByHighlight.readinessReason ?? "", /仍需确认/);

  // 4. Explicit read-only review admission in reply text blocks false green
  const guardedByReplyText = guardHandoffBriefReadiness(
    { ...optimisticBrief, highlights: [] },
    {
      matterPhase: "completed",
      resultText: "这轮只做了复核，GitLab 上 14 个仍然打开。",
    },
  );
  assert.equal(guardedByReplyText.readiness, "needs_next_step");
  assert.match(guardedByReplyText.readinessReason ?? "", /复核分析/);

  // 5. Truly closed ledger + clean brief keeps ready_to_close
  const cleanClosed = guardHandoffBriefReadiness(
    {
      currentState: "已关闭 3 个过期 MR 并完成全部收尾。",
      readiness: "ready_to_close",
      nextActions: [],
      source: "agent_tool",
      generatedAt: 2000,
    },
    {
      matterPhase: "completed",
      resultText: "3 个目标 MR 已关闭，其余 8 个已保留记录。",
      workingLedger: {
        version: 2,
        items: [
          { id: "i1", title: "关闭 3 个 MR", status: "done", updatedAt: 2000, source: "agent" },
          { id: "i2", title: "内购范围", status: "deferred", updatedAt: 2000, source: "user" },
        ],
        deliverables: [
          { id: "d1", kind: "mr", label: "Glow !2374", status: "closed", updatedAt: 2000, source: "agent" },
          { id: "d2", kind: "doc", label: "复核报告", status: "ready", updatedAt: 2000, source: "auto" },
        ],
        decisions: [],
        turnDeltas: [],
        updatedAt: 2000,
      },
    },
  );
  assert.equal(cleanClosed.readiness, "ready_to_close");
});
