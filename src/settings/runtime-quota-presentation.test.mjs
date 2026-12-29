import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLocalUsageMetrics,
  formatQuotaWindowTooltip,
  groupQuotaWindows,
  quotaWindowTone,
  shouldShowPlanBadge,
} from "./runtime-quota-presentation.ts";

test("shouldShowPlanBadge hides redundant labels matching the engine title and keeps tier labels", () => {
  assert.equal(shouldShowPlanBadge("ChatGPT Pro", "Codex"), true);
  assert.equal(shouldShowPlanBadge("Claude Max 5x", "Claude Code"), true);
  assert.equal(shouldShowPlanBadge("多模型 / BYOK", "Hermes"), true);
  assert.equal(shouldShowPlanBadge("多模型 / Gateway", "OpenClaw"), true);
  assert.equal(shouldShowPlanBadge("Antigravity 账号", "Antigravity"), false);
  assert.equal(shouldShowPlanBadge("DeepSeek Harness", "DeepSeek Harness"), false);
  assert.equal(shouldShowPlanBadge(undefined, "Codex"), false);
});

test("quotaWindowTone distinguishes untouched idle buckets from active, warning, and exhausted windows", () => {
  assert.equal(
    quotaWindowTone({ id: "3p-5h", label: "5 小时", usedPercent: 0, remainingPercent: 100, status: "ok" }),
    "idle",
  );
  assert.equal(
    quotaWindowTone({
      id: "gemini-5h",
      label: "5 小时",
      usedPercent: 24.7,
      remainingPercent: 75.3,
      resetsAt: 1_800_000_000_000,
      status: "ok",
    }),
    "ok",
  );
  assert.equal(
    quotaWindowTone({ id: "w", label: "5 小时", usedPercent: 85, remainingPercent: 15, status: "warning" }),
    "warn",
  );
  assert.equal(
    quotaWindowTone({ id: "d", label: "5 小时", usedPercent: 100, remainingPercent: 0, status: "limit_reached" }),
    "danger",
  );
});

test("groupQuotaWindows groups Antigravity pools, strips repeated prefixes, and marks idle pools", () => {
  const grouped = groupQuotaWindows([
    {
      id: "gemini-5h",
      group: "Gemini",
      label: "Gemini · 5 小时",
      usedPercent: 24.7,
      remainingPercent: 75.3,
      resetsAt: 1_800_000_000_000,
      status: "ok",
    },
    {
      id: "gemini-weekly",
      group: "Gemini",
      label: "Gemini · 7 天",
      usedPercent: 45,
      remainingPercent: 55,
      resetsAt: 1_800_200_000_000,
      status: "ok",
    },
    {
      id: "3p-5h",
      label: "Claude/GPT · 5 小时",
      usedPercent: 0,
      remainingPercent: 100,
      status: "ok",
    },
    {
      id: "3p-weekly",
      label: "Claude/GPT · 7 天",
      usedPercent: 0,
      remainingPercent: 100,
      status: "ok",
    },
  ]);

  assert.equal(grouped.grouped, true);
  assert.equal(grouped.hasAnyReset, true);
  assert.equal(grouped.groups.length, 2);

  assert.equal(grouped.groups[0]?.group, "Gemini");
  assert.equal(grouped.groups[0]?.allIdle, false);
  assert.deepEqual(
    grouped.groups[0]?.items.map((i) => i.shortLabel),
    ["5 小时", "7 天"],
  );

  assert.equal(grouped.groups[1]?.group, "Claude/GPT");
  assert.equal(grouped.groups[1]?.allIdle, true);
  assert.deepEqual(
    grouped.groups[1]?.items.map((i) => i.shortLabel),
    ["5 小时", "7 天"],
  );

  const flat = groupQuotaWindows([
    {
      id: "primary",
      label: "7 天窗口",
      usedPercent: 15,
      remainingPercent: 85,
      resetsAt: 1_800_000_000_000,
      status: "ok",
    },
  ]);
  assert.equal(flat.grouped, false);
  assert.equal(flat.groups.length, 1);
  assert.equal(flat.groups[0]?.items[0]?.shortLabel, "7 天窗口");
});

test("buildLocalUsageMetrics produces structured items and omits empty usage", () => {
  const empty = buildLocalUsageMetrics(
    {
      providerId: "rt:agy",
      coverage: "live_quota",
      source: "Antigravity",
      billingMode: "subscription",
      windows: [],
      localUsage: {
        providerId: "rt:agy",
        todayRuns: 0,
        todayInputTokens: 0,
        todayOutputTokens: 0,
        todayEstimatedCostUsd: 0,
        monthRuns: 0,
        monthInputTokens: 0,
        monthOutputTokens: 0,
        monthEstimatedCostUsd: 0,
      },
      checkedAt: 0,
    },
    (n) => `${n}`,
    (usd) => `$${usd.toFixed(2)}`,
  );
  assert.deepEqual(empty, []);

  const rich = buildLocalUsageMetrics(
    {
      providerId: "rt:codex",
      coverage: "live_quota",
      source: "Codex",
      billingMode: "subscription",
      creditsBalance: "54,216.53",
      windows: [],
      localUsage: {
        providerId: "rt:codex",
        todayRuns: 10,
        todayInputTokens: 100,
        todayOutputTokens: 100,
        todayEstimatedCostUsd: 0,
        monthRuns: 18,
        monthInputTokens: 10_000_000,
        monthOutputTokens: 4_300_000,
        monthEstimatedCostUsd: 1.25,
      },
      checkedAt: 0,
    },
    (n) => `${(n / 1_000_000).toFixed(1)}M`,
    (usd) => `$${usd.toFixed(2)}`,
  );
  assert.deepEqual(rich, [
    { key: "credits", label: "积分", value: "54,216.53", emphasis: true },
    { key: "monthRuns", label: "本月", value: "18 次" },
    { key: "monthTokens", label: "Tokens", value: "14.3M" },
    { key: "monthCost", label: "估算", value: "$1.25" },
    { key: "todayRuns", label: "今日", value: "10 次" },
  ]);
});

test("formatQuotaWindowTooltip shows exact credit counts when limit/remaining are present and falls back to percent", () => {
  const withCounts = formatQuotaWindowTooltip(
    {
      id: "codebuddy-credits",
      label: "周期额度",
      usedPercent: 30,
      remainingPercent: 70,
      limit: 2500,
      used: 750,
      remaining: 1750,
      status: "ok",
    },
    "01/25 00:00 重置",
  );
  assert.equal(withCounts, "周期额度：剩余 1,750 / 2,500（70%）· 已用 750（01/25 00:00 重置）");

  const percentOnly = formatQuotaWindowTooltip(
    {
      id: "primary",
      label: "7 天窗口",
      usedPercent: 15,
      remainingPercent: 85,
      status: "ok",
    },
    "周三 08:00 重置",
  );
  assert.equal(percentOnly, "7 天窗口：已用 15% · 剩余 85%（周三 08:00 重置）");
});
