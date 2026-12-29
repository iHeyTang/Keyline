import assert from "node:assert/strict";
import test from "node:test";
import {
  filterUnifiedAutomationRules,
  formatAutomationRuleRailSubtitle,
  formatSignalFlowSourcesSummary,
  formatSignalTriggerDetailLine,
  hasPullableSignalTrigger,
} from "./automation-view-model.ts";

const baseFlow = {
  id: "flow:demo-1",
  title: "线上告警联动",
  enabled: true,
  source: { kind: "connector_event", platform: "feishu", externalChatId: "oc_ops" },
  filter: {},
  governor: {
    dedupMode: "on_change_update_linked",
    maxConcurrentActive: 2,
    maxDispatchPerRun: 5,
    dailyDispatchLimit: 30,
    cooldownSec: 0,
    batchWindowSec: 0,
  },
  target: { kind: "wake_or_create_matter", promptTemplate: "排查异常" },
  effectPolicy: { defaultWriteMode: "stage_for_review" },
  seeded: true,
  triggerCount: 0,
  consecutiveErrors: 0,
  createdAt: 1,
  updatedAt: 1,
};

test("formatSignalFlowSourcesSummary and hasPullableSignalTrigger reflect single, dual, and multi-trigger bindings", () => {
  assert.equal(formatSignalFlowSourcesSummary(baseFlow), "外部渠道消息");
  assert.equal(hasPullableSignalTrigger(baseFlow), false);

  const dualFallback = {
    ...baseFlow,
    triggers: [
      { id: "primary", role: "primary", source: baseFlow.source },
      { id: "fb-1", role: "fallback", source: { kind: "micro_tool", toolId: "tool:check-alerts", pollIntervalSec: 300 } },
    ],
  };
  assert.equal(formatSignalFlowSourcesSummary(dualFallback), "外部渠道消息 + 小工具轮询兜底");
  assert.equal(hasPullableSignalTrigger(dualFallback), true);
  assert.equal(
    formatAutomationRuleRailSubtitle({ kind: "signal_flow", id: "signal_flow:flow:demo-1", enabled: true, flow: dualFallback }),
    "外部渠道消息 + 小工具轮询兜底 → 续接/新建任务",
  );

  const triple = {
    ...baseFlow,
    triggers: [
      { id: "primary", role: "primary", source: baseFlow.source },
      { id: "fb-1", role: "fallback", source: { kind: "web_url", url: "https://status.example.com/health" } },
      { id: "fb-2", role: "fallback", source: { kind: "webhook", pathSlug: "alerts-backup" } },
    ],
  };
  assert.equal(formatSignalFlowSourcesSummary(triple), "外部渠道消息 + 网页变更 等 3 路");
  assert.equal(formatSignalTriggerDetailLine(triple.triggers[1]), "status.example.com/health");
  assert.equal(formatSignalTriggerDetailLine(triple.triggers[2]), "/api/webhooks/signal/alerts-backup");

  // Search matches secondary trigger source labels too
  const rules = [{ kind: "signal_flow", id: "signal_flow:flow:demo-1", enabled: true, flow: dualFallback }];
  assert.equal(filterUnifiedAutomationRules({ rules, query: "小工具轮询" }).length, 1);
  assert.equal(filterUnifiedAutomationRules({ rules, query: "不存在的来源" }).length, 0);
});
