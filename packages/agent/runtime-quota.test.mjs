import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseStructuredCliLine } from "./execution-trace.ts";
import { extractAcpUsage } from "./runtime-adapter.ts";
import {
  detectRateLimitFromErrorText,
  maskAccountEmail,
  parseClaudeAuthStatusPayload,
  parseCodexQuotaPayload,
  parseStreamRateLimitObject,
  RuntimeQuotaService,
} from "./runtime-quota.ts";
import { AgentStore } from "./store.ts";

test("parseCodexQuotaPayload parses ChatGPT Pro live windows, credits, and masked email", () => {
  const parsed = parseCodexQuotaPayload(
    {
      account: {
        type: "chatgpt",
        email: "zhangdehui@example.com",
        planType: "pro",
      },
      requiresOpenaiAuth: true,
    },
    {
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: "codex",
        planType: "pro",
        primary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: 1797393021 },
        secondary: { usedPercent: 85, windowDurationMins: 300, resetsAt: 1797310000 },
        credits: { hasCredits: true, unlimited: false, balance: "54216.5281370000" },
        spendControlReached: false,
        rateLimitReachedType: null,
      },
    },
  );

  assert.equal(parsed.coverage, "live_quota");
  assert.equal(parsed.billingMode, "subscription");
  assert.equal(parsed.planLabel, "ChatGPT Pro");
  assert.equal(parsed.accountLabel, "zh***@example.com");
  assert.equal(parsed.creditsBalance, "54,216.53");
  assert.equal(parsed.limitReached, undefined);
  assert.equal(parsed.windows.length, 2);
  assert.equal(parsed.windows[0]?.label, "7 天窗口");
  assert.equal(parsed.windows[0]?.remainingPercent, 91);
  assert.equal(parsed.windows[0]?.resetsAt, 1797393021 * 1000);
  assert.equal(parsed.windows[0]?.status, "ok");
  assert.equal(parsed.windows[1]?.label, "5 小时窗口");
  assert.equal(parsed.windows[1]?.remainingPercent, 15);
  assert.equal(parsed.windows[1]?.status, "warning");
});

test("parseCodexQuotaPayload handles API Key billing mode and exhausted limit flag", () => {
  const apiKeyParsed = parseCodexQuotaPayload(
    { account: { type: "apiKey" }, requiresOpenaiAuth: true },
    null,
  );
  assert.equal(apiKeyParsed.coverage, "official_plan");
  assert.equal(apiKeyParsed.billingMode, "api_key");
  assert.equal(apiKeyParsed.planLabel, "OpenAI API 按量");
  assert.equal(apiKeyParsed.windows.length, 0);

  const reachedParsed = parseCodexQuotaPayload(
    { account: { type: "chatgpt", planType: "plus", workspaceName: "Core Team" } },
    {
      ordinaryUsageAllowed: false,
      rateLimits: {
        planType: "plus",
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1797393021 },
        rateLimitReachedType: "primary",
      },
    },
  );
  assert.equal(reachedParsed.accountLabel, "Core Team");
  assert.equal(reachedParsed.limitReached, true);
  assert.equal(reachedParsed.windows[0]?.status, "limit_reached");
  assert.equal(reachedParsed.windows[0]?.remainingPercent, 0);
});

test("parseClaudeAuthStatusPayload distinguishes Max/Pro OAuth, ANTHROPIC_API_KEY, and logged-out JSON", () => {
  const maxSub = parseClaudeAuthStatusPayload(
    JSON.stringify({
      loggedIn: true,
      authMethod: "claudeai",
      apiProvider: "firstParty",
      subscriptionType: "max_5x",
      email: "alice@company.io",
    }),
    {},
  );
  assert.equal(maxSub.loggedIn, true);
  assert.equal(maxSub.planLabel, "Claude Max 5x");
  assert.equal(maxSub.billingMode, "subscription");
  assert.equal(maxSub.accountLabel, "al***@company.io");

  const apiKeyFallback = parseClaudeAuthStatusPayload(
    JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" }),
    { ANTHROPIC_API_KEY: "sk-ant-test" },
  );
  assert.equal(apiKeyFallback.loggedIn, true);
  assert.equal(apiKeyFallback.billingMode, "api_key");
  assert.equal(apiKeyFallback.planLabel, "Anthropic API 按量");

  const loggedOut = parseClaudeAuthStatusPayload(
    JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" }),
    {},
  );
  assert.equal(loggedOut.loggedIn, false);
  assert.equal(loggedOut.coverage, "local_only");
  assert.equal(loggedOut.planLabel, undefined);
});

test("parseStructuredCliLine and parseStreamRateLimitObject capture Claude rate_limit_event frames", () => {
  const line = JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed_warning",
      rateLimitType: "five_hour",
      utilization: 0.84,
      resetsAt: 1797400000,
    },
  });
  const actions = parseStructuredCliLine(line);
  assert.ok(actions && actions.length === 1);
  assert.equal(actions[0]?.type, "rate_limit");
  if (actions[0]?.type === "rate_limit") {
    assert.equal(actions[0].windows.length, 1);
    assert.equal(actions[0].windows[0]?.id, "five_hour");
    assert.equal(actions[0].windows[0]?.label, "5 小时窗口");
    assert.equal(actions[0].windows[0]?.usedPercent, 84);
    assert.equal(actions[0].windows[0]?.remainingPercent, 16);
    assert.equal(actions[0].windows[0]?.status, "warning");
    assert.equal(actions[0].windows[0]?.resetsAt, 1797400000 * 1000);
  }

  const multi = parseStreamRateLimitObject({
    type: "rate_limit_event",
    rate_limits: {
      five_hour: { utilization: 0.35, resets_at: "2026-12-10T23:00:00Z" },
      seven_day: { utilization: 0.2, resets_at: "2026-12-16T00:00:00Z" },
    },
  });
  assert.equal(multi?.windows.length, 2);
  assert.equal(multi?.windows[0]?.remainingPercent, 65);
  assert.equal(multi?.windows[1]?.remainingPercent, 80);
});

test("detectRateLimitFromErrorText identifies 429 / quota errors and extracts reset countdown", () => {
  const now = 1_700_000_000_000;
  const hit = detectRateLimitFromErrorText("HTTP 429 Too Many Requests: You hit your 5 hour usage limit. Please try again in 2h 15m.", now);
  assert.ok(hit);
  assert.equal(hit.resetsAt, now + (2 * 3600 + 15 * 60) * 1000);

  const nonRateLimit = detectRateLimitFromErrorText("ENOENT: no such file or directory, open '/tmp/foo.txt'", now);
  assert.equal(nonRateLimit, undefined);
});

test("extractAcpUsage reads ACP usage_update cost.amount in USD", () => {
  const usage = extractAcpUsage({
    sessionUpdate: "usage_update",
    used: 4200,
    size: 200000,
    cost: { amount: 0.042, currency: "USD" },
  });
  assert.ok(usage);
  assert.equal(usage.costUsd, 0.042);
});

test("maskAccountEmail masks local-part cleanly without exposing full email", () => {
  assert.equal(maskAccountEmail("zhang@example.com"), "zh***@example.com");
  assert.equal(maskAccountEmail("a@b.co"), "a***@b.co");
  assert.equal(maskAccountEmail("My Org Workspace"), "My Org Workspace");
});

test("WorkspaceStore.listUsageSummaryByProvider aggregates today and current month usage per provider", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-quota-store-"));
  try {
    const agentStore = new AgentStore(root);
    const store = agentStore.workspace;
    const now = new Date(2026, 11, 10, 15, 0, 0).getTime(); // 2026-12-10 15:00 local
    const earlierToday = new Date(2026, 11, 10, 9, 30, 0).getTime();
    const earlierThisMonth = new Date(2026, 11, 3, 12, 0, 0).getTime();
    const lastMonth = new Date(2026, 10, 28, 12, 0, 0).getTime();

    store.recordUsageLedger({ providerId: "rt:codex", inputTokens: 1000, outputTokens: 500, estimatedCostUsd: 0.05 }, earlierToday);
    store.recordUsageLedger({ providerId: "rt:codex", inputTokens: 2000, outputTokens: 1000, estimatedCostUsd: 0.12 }, earlierThisMonth);
    store.recordUsageLedger({ providerId: "rt:codex", inputTokens: 9999, outputTokens: 9999, estimatedCostUsd: 5.0 }, lastMonth);
    store.recordUsageLedger({ providerId: "rt:claude", inputTokens: 400, outputTokens: 200, estimatedCostUsd: 0.02 }, earlierToday);

    const summary = store.listUsageSummaryByProvider(now);
    assert.equal(summary["rt:codex"]?.todayRuns, 1);
    assert.equal(summary["rt:codex"]?.todayInputTokens, 1000);
    assert.equal(summary["rt:codex"]?.monthRuns, 2);
    assert.equal(summary["rt:codex"]?.monthInputTokens, 3000);
    assert.equal(summary["rt:codex"]?.monthOutputTokens, 1500);
    assert.ok(Math.abs((summary["rt:codex"]?.monthEstimatedCostUsd ?? 0) - 0.17) < 1e-6);
    assert.equal(summary["rt:codex"]?.lastUsedAt, earlierToday);
    assert.equal(summary["rt:claude"]?.todayRuns, 1);
    assert.equal(summary["rt:claude"]?.monthRuns, 1);

    // Workspace setting JSON round-trip
    store.setWorkspaceSettingJson("runtime_quota_stream_cache_v1", { version: 1, providers: { "rt:claude": { limitReached: false } } });
    const loaded = store.getWorkspaceSettingJson("runtime_quota_stream_cache_v1");
    assert.equal(loaded?.version, 1);
    assert.equal(loaded?.providers["rt:claude"]?.limitReached, false);
    agentStore.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("RuntimeQuotaService merges passive Claude stream windows, persists, expires old windows, and clears alerts on recovery", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "keyline-quota-home-"));
  try {
    mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
    writeFileSync(join(fakeHome, ".gemini", "oauth_creds.json"), JSON.stringify({ ok: true }));

    let now = 1_797_000_000_000;
    let persisted = null;

    const claudeProvider = {
      id: "rt:claude",
      name: "Claude Code CLI",
      kind: "cli_process",
      preset: "claude",
      command: "claude",
      available: true,
      config: {},
      createdAt: now,
      updatedAt: now,
    };
    const geminiProvider = {
      id: "rt:gemini",
      name: "Gemini CLI",
      kind: "cli_process",
      preset: "gemini",
      command: "gemini",
      available: true,
      config: {},
      createdAt: now,
      updatedAt: now,
    };

    const service = new RuntimeQuotaService({
      getLocalUsageByProvider: () => ({
        "rt:claude": {
          providerId: "rt:claude",
          todayRuns: 3,
          todayInputTokens: 6000,
          todayOutputTokens: 2000,
          todayEstimatedCostUsd: 0.14,
          monthRuns: 12,
          monthInputTokens: 30000,
          monthOutputTokens: 10000,
          monthEstimatedCostUsd: 0.72,
          lastUsedAt: now - 10_000,
        },
      }),
      loadPersistedState: () => persisted,
      savePersistedState: (state) => { persisted = state; },
      claudeProbeOverride: async () => ({
        code: 0,
        stdout: JSON.stringify({
          loggedIn: true,
          authMethod: "claudeai",
          apiProvider: "firstParty",
          subscriptionType: "pro",
          email: "dev@keyline.ai",
        }),
        stderr: "",
      }),
      env: {},
      homeDir: fakeHome,
      nowFn: () => now,
    });

    // Before first stream event: Claude shows plan + helpful hint
    const initial = await service.getQuotaStatuses([claudeProvider, geminiProvider]);
    const claudeInit = initial.find((s) => s.providerId === "rt:claude");
    const geminiInit = initial.find((s) => s.providerId === "rt:gemini");
    assert.equal(claudeInit?.planLabel, "Claude Pro");
    assert.equal(claudeInit?.coverage, "official_plan");
    assert.equal(claudeInit?.localUsage.monthRuns, 12);
    assert.equal(geminiInit?.planLabel, "Google 账号登录");
    assert.equal(geminiInit?.usagePageUrl, "https://aistudio.google.com/usage");

    // Passive stream capture updates windows & persists state
    service.recordStreamQuota("rt:claude", {
      windows: [{
        id: "five_hour",
        label: "5 小时窗口",
        usedPercent: 62,
        remainingPercent: 38,
        windowMinutes: 300,
        resetsAt: now + 3_600_000,
        status: "ok",
      }],
    });
    assert.ok(persisted?.providers["rt:claude"]?.windows?.length === 1);

    const withStream = await service.getQuotaStatus(claudeProvider);
    assert.equal(withStream.coverage, "stream_quota");
    assert.equal(withStream.windows[0]?.remainingPercent, 38);

    // Rate-limit alert shows up and clears on recovery
    service.recordRateLimitAlert("rt:claude", {
      message: "最近调用触发上游限额或限流：429 Too Many Requests",
      detectedAt: now,
      resetsAt: now + 1_800_000,
    });
    const alerted = await service.getQuotaStatus(claudeProvider);
    assert.ok(alerted.rateLimitAlert);

    service.clearRateLimitAlert("rt:claude");
    const recovered = await service.getQuotaStatus(claudeProvider);
    assert.equal(recovered.rateLimitAlert, undefined);

    // After reset timestamp passes, stale stream window is automatically pruned
    now += 4_000_000;
    const expired = await service.getQuotaStatus(claudeProvider);
    assert.equal(expired.windows.length, 0);
    assert.equal(expired.coverage, "official_plan");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
