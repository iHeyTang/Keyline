import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseStructuredCliLine } from "./execution-trace.ts";
import { extractAcpUsage } from "./runtime-adapter.ts";
import {
  detectRateLimitFromErrorText,
  detectSilentQuotaCompletionError,
  emptyLocalUsageSummary,
  maskAccountEmail,
  matchQuotaWindowsForModel,
  parseAgyUsagePayload,
  parseClaudeAuthStatusPayload,
  parseCodeBuddyQuotaPayload,
  parseCodexQuotaPayload,
  parseStreamRateLimitObject,
  probeCodeBuddyBilling,
  RuntimeQuotaService,
} from "./runtime-quota.ts";
import { resolveCodeBuddyAuthFilePath } from "./codebuddy-control.ts";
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

test("Codex only uses valid credits for ordinary quota and preserves account restrictions", () => {
  const parse = (credits, accountLimit = {}) => parseCodexQuotaPayload(null, {
    ordinaryUsageAllowed: false,
    rateLimits: {
      primary: { usedPercent: 100, windowDurationMins: 10080 },
      rateLimitReachedType: "rate_limit_reached",
      credits,
      ...accountLimit,
    },
  });
  const paid = { hasCredits: true, balance: "1234.50" };
  for (const credits of [paid, { unlimited: true }, { hasCredits: true, balance: 0.001 }]) {
    const parsed = parse(credits);
    assert.ok(!parsed.limitReached);
    assert.equal(parsed.windows[0].remainingPercent, 0);
  }
  for (const credits of [null, { hasCredits: false, balance: "1234.50" },
    ...["0", "-1", "unknown", "Infinity"].map((balance) => ({ hasCredits: true, balance }))]) {
    assert.equal(parse(credits).limitReached, true);
  }
  assert.equal(parse(paid, { spendControlReached: true }).limitReached, true);
  assert.equal(parse(paid, { individualLimit: { remainingPercent: 0 } }).limitReached, true);
  assert.equal(parse(paid, { rateLimitReachedType: "workspace_member_credits_depleted" }).limitReached, true);
});

test("Codex credit eligibility survives stream state reload without clearing a real 429", async () => {
  const now = 1_800_000_000_000;
  const provider = { id: "rt:codex", name: "Codex", preset: "codex", available: true, config: {} };
  const weekly = { id: "primary", label: "7 天窗口", usedPercent: 100, remainingPercent: 0, resetsAt: now + 3600_000 };
  let persisted = {
    version: 1,
    providers: { [provider.id]: {
      windows: [weekly],
      updatedAt: now,
      limitReached: true,
      rateLimitAlert: { message: "当前已触发官方周期限额，请等待额度重置或切换引擎", detectedAt: now },
    } },
  };
  const service = () => new RuntimeQuotaService({
    getLocalUsageByProvider: () => ({}),
    loadPersistedState: () => persisted,
    savePersistedState: (state) => { persisted = state; },
    nowFn: () => now,
    codexProbeOverride: async () => ({
      rateLimits: { rateLimits: {
        primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: weekly.resetsAt },
        credits: { hasCredits: true, balance: "25" },
      } },
    }),
  });
  const live = service();
  const snapshot = await live.getQuotaStatus(provider);
  assert.equal(snapshot.rateLimitAlert, undefined);
  assert.equal(live.getQuickHealth(provider).status, "warning");

  live.recordStreamQuota(provider.id, { windows: [weekly] });
  const reloaded = service();
  assert.equal(reloaded.getQuickHealth(provider).status, "warning");
  reloaded.recordRateLimitAlert(provider.id, { message: "HTTP 429 Too Many Requests", detectedAt: now });
  reloaded.recordStreamQuota(provider.id, { codexQuotaAccess: "included_only", limitReached: true, windows: [weekly] });
  reloaded.recordStreamQuota(provider.id, { codexQuotaAccess: "credits", windows: [weekly] });
  await reloaded.getQuotaStatus(provider, { force: true });
  assert.equal(reloaded.getQuickHealth(provider).status, "rate_limited");
  assert.equal(reloaded.getQuickHealth(provider, now + 6 * 3600_000).status, "ok");
});

test("new Codex probes supersede older windows and streamed spending caps respect their reset", async () => {
  let now = 1_800_000_000_000;
  const provider = { id: "rt:codex", name: "Codex", preset: "codex", available: true, config: {} };
  const resetsAt = now + 3600_000;
  const service = new RuntimeQuotaService({
    getLocalUsageByProvider: () => ({}),
    nowFn: () => now,
    codexProbeOverride: async () => ({
      rateLimits: { rateLimits: {
        primary: { usedPercent: 100, resetsAt },
        credits: { hasCredits: false },
      } },
    }),
  });
  const low = { id: "primary", label: "7 天窗口", usedPercent: 30, remainingPercent: 70, resetsAt };
  service.recordStreamQuota(provider.id, { codexQuotaAccess: "credits", windows: [low] });
  now += 1;
  await service.getQuotaStatus(provider, { force: true });
  assert.equal(service.getQuickHealth(provider).status, "rate_limited");

  service.recordStreamQuota(provider.id, { codexQuotaAccess: "blocked", windows: [low], resetsAt });
  assert.equal(service.getQuickHealth(provider, now + 120_000).status, "rate_limited");
  assert.equal(service.getQuickHealth(provider, now + 120_000).resetsAt, resetsAt);
  assert.equal(service.getQuickHealth(provider, resetsAt).status, "ok");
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
  assert.ok(detectRateLimitFromErrorText("⚠ Your AI credits balance is too low to continue.", now));
  assert.equal(detectRateLimitFromErrorText("Your AI credits balance is 20%.", now), undefined);

  const nonRateLimit = detectRateLimitFromErrorText("ENOENT: no such file or directory, open '/tmp/foo.txt'", now);
  assert.equal(nonRateLimit, undefined);

  const silentBanner = detectSilentQuotaCompletionError(
    "⚠️ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 17m51s.",
    now,
  );
  assert.ok(silentBanner, "expected Antigravity 5-hour third-party usage limit banner to be detected");
  assert.equal(silentBanner.resetsAt, now + ((17 * 60) + 51) * 1000);
  assert.equal(
    detectSilentQuotaCompletionError("刚查了日志，报错是 5-hour third-party usage limit reached，建议切 Gemini。", now),
    undefined,
    "normal discussion mentioning usage limit must not be misclassified as a standalone quota banner",
  );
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
    const kimiProvider = {
      id: "rt:kimi",
      name: "Kimi Code CLI",
      kind: "acp_local",
      preset: "kimi",
      command: "kimi",
      available: true,
      config: { env: { KIMI_API_KEY: "example" } },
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
    const initial = await service.getQuotaStatuses([claudeProvider, kimiProvider]);
    const claudeInit = initial.find((s) => s.providerId === "rt:claude");
    const kimiInit = initial.find((s) => s.providerId === "rt:kimi");
    assert.equal(claudeInit?.planLabel, "Claude Pro");
    assert.equal(claudeInit?.coverage, "official_plan");
    assert.equal(claudeInit?.localUsage.monthRuns, 12);
    assert.equal(kimiInit?.planLabel, "Moonshot API 按量");
    assert.equal(kimiInit?.usagePageUrl, "https://platform.moonshot.cn/console/account");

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

test("parseAgyUsagePayload parses grouped 5h/weekly buckets, orders windows, and strips epoch-zero reset times", () => {
  const now = Date.parse("2026-12-11T06:03:00Z");
  const sampleJson = JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    response: [
      "Gemini Models\tWeekly Limit Remaining\t55%\t2026-12-14T08:34:44Z",
      "Gemini Models\tFive Hour Limit Remaining\t76%\t2026-12-11T07:43:08Z",
      "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
      "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
    ].join("\n"),
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.5525436401367188,
                reset_time: "2026-12-14T08:34:44Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.7633605599403381,
                reset_time: "2026-12-11T07:43:08Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });

  const parsed = parseAgyUsagePayload(sampleJson, "", 0, now);
  assert.equal(parsed.coverage, "live_quota");
  assert.equal(parsed.source, "Antigravity 官方实时额度");
  assert.equal(parsed.billingMode, "subscription");
  assert.equal(parsed.planLabel, "Antigravity 账号");
  assert.equal(parsed.limitReached, undefined);
  assert.equal(parsed.windows.length, 4);

  assert.equal(parsed.windows[0]?.id, "gemini-5h");
  assert.equal(parsed.windows[0]?.group, "Gemini");
  assert.equal(parsed.windows[0]?.label, "Gemini · 5 小时");
  assert.equal(parsed.windows[0]?.remainingPercent, 76.3);
  assert.equal(parsed.windows[0]?.usedPercent, 23.7);
  assert.equal(parsed.windows[0]?.windowMinutes, 300);
  assert.equal(parsed.windows[0]?.resetsAt, Date.parse("2026-12-11T07:43:08Z"));
  assert.equal(parsed.windows[0]?.status, "ok");

  assert.equal(parsed.windows[1]?.id, "gemini-weekly");
  assert.equal(parsed.windows[1]?.group, "Gemini");
  assert.equal(parsed.windows[1]?.label, "Gemini · 7 天");
  assert.equal(parsed.windows[1]?.remainingPercent, 55.3);
  assert.equal(parsed.windows[1]?.usedPercent, 44.7);
  assert.equal(parsed.windows[1]?.windowMinutes, 10080);
  assert.equal(parsed.windows[1]?.resetsAt, Date.parse("2026-12-14T08:34:44Z"));

  assert.equal(parsed.windows[2]?.id, "3p-5h");
  assert.equal(parsed.windows[2]?.group, "Claude/GPT");
  assert.equal(parsed.windows[2]?.label, "Claude/GPT · 5 小时");
  assert.equal(parsed.windows[2]?.remainingPercent, 100);
  assert.equal(parsed.windows[2]?.resetsAt, undefined);

  assert.equal(parsed.windows[3]?.id, "3p-weekly");
  assert.equal(parsed.windows[3]?.group, "Claude/GPT");
  assert.equal(parsed.windows[3]?.label, "Claude/GPT · 7 天");
  assert.equal(parsed.windows[3]?.remainingPercent, 100);
  assert.equal(parsed.windows[3]?.resetsAt, undefined);
});

test("parseAgyUsagePayload handles warning/exhausted buckets, TSV fallback, auth error, and offline fallback", () => {
  const now = Date.parse("2026-12-11T06:03:00Z");

  // Noisy log prefix + exhausted / warning thresholds
  const noisy = `I1211 14:00:00 server.go:1] ready\n${JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [{
          name: "Gemini Models",
          buckets: [
            { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-11T08:00:00Z" },
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.14, reset_time: "2026-12-14T08:00:00Z" },
          ],
        }],
      },
    },
  })}`;
  const exhausted = parseAgyUsagePayload(noisy, "", 0, now);
  assert.equal(exhausted.coverage, "live_quota");
  assert.equal(exhausted.limitReached, true);
  assert.equal(exhausted.windows[0]?.status, "limit_reached");
  assert.equal(exhausted.windows[1]?.status, "warning");

  // TSV fallback when command.data.groups is absent
  const tsvOnly = parseAgyUsagePayload(
    "Gemini Models\tWeekly Limit Remaining\t42%\t2026-12-14T08:34:44Z\nGemini Models\tFive Hour Limit Remaining\t80%\t2026-12-11T07:43:08Z\n",
    "",
    0,
    now,
  );
  assert.equal(tsvOnly.coverage, "live_quota");
  assert.equal(tsvOnly.windows.length, 2);
  assert.equal(tsvOnly.windows[0]?.label, "Gemini · 5 小时");
  assert.equal(tsvOnly.windows[0]?.remainingPercent, 80);
  assert.equal(tsvOnly.windows[1]?.label, "Gemini · 7 天");
  assert.equal(tsvOnly.windows[1]?.remainingPercent, 42);

  // Unauthenticated output
  const unauth = parseAgyUsagePayload("", "Error: user is not logged in. Please sign in first.", 1, now);
  assert.equal(unauth.coverage, "local_only");
  assert.equal(unauth.planLabel, undefined);
  assert.ok(unauth.note?.includes("尚未登录 Antigravity"));

  // Offline / unknown failure falls back gracefully
  const offline = parseAgyUsagePayload("", "dial tcp: lookup failed", 1, now);
  assert.equal(offline.coverage, "official_plan");
  assert.equal(offline.planLabel, "Antigravity 账号");
  assert.equal(offline.windows.length, 0);
});

test("Antigravity disabled buckets never count as usable or exhausted quota", () => {
  const disabled = { id: "gemini-5h", window: "5h", remaining_fraction: 0.96358, disabled: true };
  const parse = (buckets) => parseAgyUsagePayload(JSON.stringify({
    response: "Gemini Models\tFive Hour Limit Remaining\t96%",
    command: { data: { groups: [{ name: "Gemini Models", buckets }] } },
  }));
  const exhausted = parse([disabled, { id: "gemini-weekly", window: "weekly", remaining_fraction: 0 }]);
  assert.deepEqual(exhausted.windows.map((w) => w.id), ["gemini-weekly"]);
  assert.equal(exhausted.limitReached, true);
  assert.deepEqual(parse([disabled]).windows, []);
  const active = parse([{ ...disabled, remaining_fraction: 0 }, { id: "gemini-weekly", remaining_fraction: 0.2 }]);
  assert.equal(active.windows[0].status, "warning");
  assert.ok(!active.limitReached);
});

test("low but positive remaining quota stays usable unless the provider rejects requests", () => {
  const service = new RuntimeQuotaService({ getLocalUsageByProvider: () => ({}) });
  const provider = { id: "rt:codex", name: "Codex", preset: "codex", available: true };
  const record = (remainingPercent, status) => {
    service.recordStreamQuota(provider.id, {
      windows: [{ id: "weekly", label: "7 天", remainingPercent, usedPercent: 100 - remainingPercent, status }],
    });
    return service.getQuickHealth(provider).status;
  };
  assert.equal(record(1, "warning"), "warning");
  assert.equal(record(0), "rate_limited");
  assert.equal(record(20, "limit_reached"), "rate_limited");
});

test("RuntimeQuotaService probes Antigravity live quota via agy usage --json and supports force refresh", async () => {
  let now = Date.parse("2026-12-11T06:03:00Z");
  let probeCalls = 0;
  let remaining = 0.75;

  const agyProvider = {
    id: "rt:agy",
    name: "Antigravity CLI",
    kind: "cli_process",
    preset: "agy",
    command: "agy",
    available: true,
    config: {},
    createdAt: now,
    updatedAt: now,
  };

  const service = new RuntimeQuotaService({
    getLocalUsageByProvider: () => ({}),
    agyProbeOverride: async () => {
      probeCalls += 1;
      return {
        code: 0,
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [{
                name: "Gemini Models",
                buckets: [{
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: remaining,
                  reset_time: "2026-12-11T08:00:00Z",
                }],
              }],
            },
          },
        }),
        stderr: "",
      };
    },
    nowFn: () => now,
  });

  const first = await service.getQuotaStatus(agyProvider);
  assert.equal(probeCalls, 1);
  assert.equal(first.coverage, "live_quota");
  assert.equal(first.planLabel, "Antigravity 账号");
  assert.equal(first.windows.length, 1);
  assert.equal(first.windows[0]?.remainingPercent, 75);

  // Within TTL uses cache
  remaining = 0.6;
  const cached = await service.getQuotaStatus(agyProvider);
  assert.equal(probeCalls, 1);
  assert.equal(cached.windows[0]?.remainingPercent, 75);

  // Force refresh hits probe again
  const refreshed = await service.getQuotaStatus(agyProvider, { force: true });
  assert.equal(probeCalls, 2);
  assert.equal(refreshed.windows[0]?.remainingPercent, 60);
  assert.equal(service.getQuickHealth(agyProvider).maxUsedPercent, 40);

  now = Date.parse("2026-12-11T08:00:01Z");
  assert.equal(service.getQuickHealth(agyProvider).maxUsedPercent, undefined, "a reset window cannot keep routing on old quota");

});

test("RuntimeQuotaService classifies Hermes and OpenClaw billing modes cleanly", async () => {
  const now = Date.parse("2026-12-11T06:03:00Z");
  const service = new RuntimeQuotaService({
    getLocalUsageByProvider: () => ({}),
    nowFn: () => now,
  });

  const [hermes, openclaw] = await service.getQuotaStatuses([
    {
      id: "rt:hermes",
      name: "Hermes Agent",
      kind: "acp_local",
      preset: "hermes",
      command: "hermes",
      available: true,
      config: { args: ["acp"] },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "rt:openclaw",
      name: "OpenClaw CLI",
      kind: "acp_local",
      preset: "openclaw",
      command: "openclaw",
      available: true,
      config: { args: ["acp"] },
      createdAt: now,
      updatedAt: now,
    },
  ]);

  assert.equal(hermes?.planLabel, "多模型 / BYOK");
  assert.equal(hermes?.billingMode, "mixed");
  assert.equal(openclaw?.planLabel, "多模型 / Gateway");
  assert.equal(openclaw?.billingMode, "mixed");
});

test("RuntimeQuotaService evaluates quota window groups and rate-limit cooldowns per model", () => {
  const now = Date.parse("2026-12-23T06:00:00Z");
  const service = new RuntimeQuotaService({
    getLocalUsageByProvider: () => ({}),
    nowFn: () => now,
  });
  const agy = {
    id: "rt:agy",
    name: "Antigravity",
    kind: "cli_process",
    preset: "agy",
    available: true,
    config: {},
    createdAt: now,
    updatedAt: now,
  };
  const windows = [
    { id: "gem-5h", group: "Gemini", label: "Gemini · 5 小时", usedPercent: 100, remainingPercent: 0, status: "limit_reached" },
    { id: "cg-5h", group: "Claude/GPT", label: "Claude/GPT · 5 小时", usedPercent: 10, remainingPercent: 90, status: "ok" },
  ];
  assert.deepEqual(matchQuotaWindowsForModel("gemini-2.5-pro", windows).map((w) => w.id), ["gem-5h"]);
  assert.deepEqual(matchQuotaWindowsForModel("claude-opus-4-6", windows).map((w) => w.id), ["cg-5h"]);
  assert.deepEqual(matchQuotaWindowsForModel("gpt-5.4", windows).map((w) => w.id), ["cg-5h"]);

  service.recordStreamQuota(agy.id, { windows });
  assert.equal(service.getQuickHealth(agy, now, "gemini-2.5-pro").status, "rate_limited");
  assert.equal(service.getQuickHealth(agy, now, "claude-opus-4-6").status, "ok");
  assert.equal(service.getQuickHealth(agy, now, "claude-opus-4-6").maxUsedPercent, 10);

  // Model-scoped rate-limit alerts only block the failed model without blocking sibling models
  service.purgeProviderState(agy.id);
  service.recordRateLimitAlert(agy.id, { message: "429 opus", detectedAt: now }, 600_000, { model: "claude-opus-4-6" });
  assert.equal(service.getQuickHealth(agy, now, "claude-opus-4-6").status, "rate_limited");
  assert.equal(service.getQuickHealth(agy, now, "gemini-2.5-pro").status, "ok");
  assert.equal(service.getQuickHealth(agy, now).status, "rate_limited");

  // Clearing a different model leaves claude-opus-4-6 cooldown intact; full clear removes all
  service.clearRateLimitAlert(agy.id, { model: "gemini-2.5-pro" });
  assert.equal(service.getQuickHealth(agy, now, "claude-opus-4-6").status, "rate_limited");
  service.clearRateLimitAlert(agy.id);
  assert.equal(service.getQuickHealth(agy, now, "claude-opus-4-6").status, "ok");
});

test("parseCodeBuddyQuotaPayload parses personal multi-package credits, cycle reset, exhausted state, and enterprise usage", () => {
  const now = Date.parse("2026-12-28T10:00:00Z");

  // Personal Pro plan with base + bonus packages and CycleEndTime
  const personal = parseCodeBuddyQuotaPayload(
    {
      ok: true,
      kind: "personal",
      summary: {
        SubscriptionPackageCode: "TCACA_code_002_AkiJS3ZHF5",
        SubscriptionPackageName: "专业版",
        IsPaidUser: true,
        Packages: [
          { PackageCode: "TCACA_code_002_AkiJS3ZHF5", CycleTotalCapacity: "2000", CycleRemainCapacity: "1250", CycleUsedCapacity: "750" },
          { PackageCode: "TCACA_code_028_NtpWi0jzXs", CycleTotalCapacity: 500, CycleRemainCapacity: 500, CycleUsedCapacity: 0 },
        ],
      },
      packages: [
        { PackageCode: "TCACA_code_002_AkiJS3ZHF5", CycleEndTime: "2027-01-25 00:00:00" },
      ],
    },
    {
      uid: "uid-secret-1",
      nickname: "余闲",
      phoneNumber: "13512344779",
      domain: "www.codebuddy.cn",
      tokenEncrypted: false,
      accessExpired: false,
      refreshUsable: true,
      authenticated: true,
    },
    { now, isOversea: false, usagePageUrl: "https://www.codebuddy.cn/profile/plan" },
  );
  assert.equal(personal.coverage, "live_quota");
  assert.equal(personal.billingMode, "subscription");
  assert.equal(personal.planLabel, "专业版");
  assert.equal(personal.accountLabel, "余闲");
  assert.equal(personal.creditsBalance, "1,750 / 2,500");
  assert.equal(personal.limitReached, undefined);
  assert.equal(personal.windows.length, 1);
  assert.equal(personal.windows[0]?.remaining, 1750);
  assert.equal(personal.windows[0]?.limit, 2500);
  assert.equal(personal.windows[0]?.remainingPercent, 70);
  assert.equal(personal.windows[0]?.usedPercent, 30);
  assert.equal(personal.windows[0]?.status, "ok");
  assert.equal(personal.windows[0]?.resetsAt, Date.parse("2027-01-25T00:00:00+08:00"));
  assert.doesNotMatch(JSON.stringify(personal), /uid-secret-1|13512344779/);

  // Personal Free plan exhausted -> limitReached + danger window + phone fallback masked
  const exhausted = parseCodeBuddyQuotaPayload(
    {
      ok: true,
      kind: "personal",
      summary: {
        SubscriptionPackageCode: "TCACA_code_008_cfWoLwvjU4",
        SubscriptionPackageName: "",
        IsPaidUser: false,
        Packages: [
          { PackageCode: "TCACA_code_008_cfWoLwvjU4", CycleTotalCapacity: 500, CycleRemainCapacity: 0, CycleUsedCapacity: 500 },
        ],
      },
    },
    {
      phoneNumber: "13812345678",
      tokenEncrypted: false,
      accessExpired: false,
      refreshUsable: true,
      authenticated: true,
    },
    { now },
  );
  assert.equal(exhausted.billingMode, "free");
  assert.equal(exhausted.planLabel, "免费版");
  assert.equal(exhausted.accountLabel, "138****5678");
  assert.equal(exhausted.creditsBalance, "0 / 500");
  assert.equal(exhausted.limitReached, true);
  assert.equal(exhausted.windows[0]?.status, "limit_reached");
  assert.equal(exhausted.windows[0]?.remainingPercent, 0);

  // Enterprise finite quota vs unlimited (-1)
  const enterpriseFinite = parseCodeBuddyQuotaPayload(
    {
      ok: true,
      kind: "enterprise",
      usage: { code: 0, data: { limitNum: 10000, credit: 8500, cycleResetTime: "2027-01-01T00:00:00Z" } },
    },
    {
      enterpriseId: "ent-1",
      enterpriseName: "Acme AI",
      tokenEncrypted: false,
      accessExpired: false,
      refreshUsable: true,
      authenticated: true,
    },
    { now },
  );
  assert.equal(enterpriseFinite.coverage, "live_quota");
  assert.equal(enterpriseFinite.billingMode, "enterprise");
  assert.equal(enterpriseFinite.planLabel, "企业版");
  assert.equal(enterpriseFinite.accountLabel, "Acme AI");
  assert.equal(enterpriseFinite.creditsBalance, "1,500 / 10,000");
  assert.equal(enterpriseFinite.windows[0]?.status, "warning");
  assert.equal(enterpriseFinite.windows[0]?.remainingPercent, 15);
  assert.equal(enterpriseFinite.windows[0]?.resetsAt, Date.parse("2027-01-01T00:00:00Z"));

  const enterpriseUnlimited = parseCodeBuddyQuotaPayload(
    {
      ok: true,
      kind: "enterprise",
      usage: { code: 0, data: { limit_num: -1, used_num: 1200 } },
    },
    {
      enterpriseId: "ent-1",
      enterpriseName: "Acme AI",
      tokenEncrypted: false,
      accessExpired: false,
      refreshUsable: true,
      authenticated: true,
    },
    { now },
  );
  assert.equal(enterpriseUnlimited.coverage, "live_quota");
  assert.equal(enterpriseUnlimited.creditsBalance, "无限额");
  assert.equal(enterpriseUnlimited.windows.length, 0);
  assert.equal(enterpriseUnlimited.limitReached, undefined);
});

test("RuntimeQuotaService pauses WorkBuddy remote quota by default and allows opt-in via KEYLINE_ENABLE_CODEBUDDY_LIVE_QUOTA=1", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-codebuddy-quota-paused-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-28T10:00:00Z");
  const workBuddy = {
    id: "rt:codebuddy",
    name: "WorkBuddy / CodeBuddy",
    kind: "cli_process",
    available: true,
    config: {},
    createdAt: now,
    updatedAt: now,
  };
  const codex = { ...workBuddy, id: "rt:codex", name: "Codex", preset: "codex" };
  const authPath = resolveCodeBuddyAuthFilePath({ HOME: dir });
  mkdirSync(join(authPath, ".."), { recursive: true });
  writeFileSync(authPath, JSON.stringify({
    account: { uid: "local-user", nickname: "Local account" },
    auth: { accessToken: "test-access-token", domain: "www.codebuddy.cn", expiresAt: now + 60_000 },
  }));
  const localUsage = { ...emptyLocalUsageSummary(workBuddy.id), todayRuns: 3, monthRuns: 3 };
  let workBuddyProbes = 0;
  const service = new RuntimeQuotaService({
    getLocalUsageByProvider: () => ({ [workBuddy.id]: localUsage }),
    getAuthState: () => assert.fail("paused quota must not check WorkBuddy login"),
    homeDir: dir,
    env: {},
    nowFn: () => now,
    codebuddyProbeOverride: async () => {
      workBuddyProbes += 1;
      return { ok: false, reason: "unauthorized", httpStatus: 401 };
    },
    codexProbeOverride: async () => ({
      account: { account: { type: "chatgpt", planType: "pro" } },
      rateLimits: { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300 } } },
    }),
  });

  const [bulk, codexQuota] = await service.getQuotaStatuses([workBuddy, codex]);
  const [manual] = await service.getQuotaStatuses([workBuddy, codex], { providerId: workBuddy.id, force: true });
  for (const snapshot of [bulk, manual]) {
    assert.equal(snapshot.coverage, "local_only");
    assert.equal(snapshot.localUsage, localUsage);
    assert.deepEqual(snapshot.windows, []);
    assert.equal(snapshot.accountLabel, undefined);
    assert.match(snapshot.note ?? "", /已暂停/);
  }
  assert.equal(workBuddyProbes, 0);
  assert.equal(codexQuota.coverage, "live_quota");
  assert.equal(codexQuota.windows[0]?.remainingPercent, 75);

  // Opting back in via KEYLINE_ENABLE_CODEBUDDY_LIVE_QUOTA=1 runs the live probe without calling getAuthState
  let envEnabledProbes = 0;
  const envEnabledService = new RuntimeQuotaService({
    getLocalUsageByProvider: () => ({ [workBuddy.id]: localUsage }),
    getAuthState: () => assert.fail("WorkBuddy quota must read local session directly without spawning CLI"),
    homeDir: dir,
    env: { KEYLINE_ENABLE_CODEBUDDY_LIVE_QUOTA: "1" },
    nowFn: () => now,
    codebuddyProbeOverride: async () => {
      envEnabledProbes += 1;
      return {
        ok: true,
        kind: "personal",
        summary: {
          SubscriptionPackageCode: "TCACA_code_006_DbXS0lrypC",
          IsPaidUser: false,
          Packages: [
            { PackageCode: "TCACA_code_006_DbXS0lrypC", CycleTotalCapacity: 500, CycleRemainCapacity: 350, CycleUsedCapacity: 150 },
          ],
        },
      };
    },
  });
  const optInSnap = await envEnabledService.getQuotaStatus(workBuddy, { force: true });
  assert.equal(envEnabledProbes, 1);
  assert.equal(optInSnap.coverage, "live_quota");
  assert.equal(optInSnap.creditsBalance, "350 / 500");
});

test("RuntimeQuotaService handles WorkBuddy live quota, $wbEncrypted, 401, private host, API key, and logged-out fallbacks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-codebuddy-quota-"));
  const now = Date.parse("2026-12-28T10:00:00Z");
  const provider = {
    id: "rt:codebuddy",
    name: "WorkBuddy / CodeBuddy",
    kind: "cli_process",
    preset: "codebuddy",
    available: true,
    config: {},
    createdAt: now,
    updatedAt: now,
  };
  const authPath = resolveCodeBuddyAuthFilePath({ HOME: dir });
  mkdirSync(join(authPath, ".."), { recursive: true });
  const baseOptions = {
    enableCodeBuddyQuota: true,
    getLocalUsageByProvider: () => ({}),
    homeDir: dir,
    env: {},
    nowFn: () => now,
  };

  try {
    // 1. Live personal quota + quick health reflects exhausted credits
    writeFileSync(authPath, JSON.stringify({
      account: { uid: "u-live", nickname: "余闲", type: "personal" },
      auth: {
        accessToken: "secret-bearer-token-never-leak",
        refreshToken: "secret-refresh",
        domain: "www.codebuddy.cn",
        expiresAt: now + 3600_000,
      },
    }));
    let probeCalls = 0;
    const liveService = new RuntimeQuotaService({
      ...baseOptions,
      codebuddyProbeOverride: async (_p, session, endpoint) => {
        probeCalls += 1;
        assert.equal(session.uid, "u-live");
        assert.equal(endpoint.apiOrigin, "https://www.codebuddy.cn");
        return {
          ok: true,
          kind: "personal",
          summary: {
            SubscriptionPackageCode: "TCACA_code_027_0FCGVA6vSa",
            SubscriptionPackageName: "旗舰版",
            IsPaidUser: true,
            Packages: [
              { PackageCode: "TCACA_code_027_0FCGVA6vSa", CycleTotalCapacity: 5000, CycleRemainCapacity: 0, CycleUsedCapacity: 5000 },
            ],
          },
          packages: [{ PackageCode: "TCACA_code_027_0FCGVA6vSa", CycleEndTime: "2027-01-10 00:00:00" }],
        };
      },
    });
    const liveSnap = await liveService.getQuotaStatus(provider, { force: true });
    assert.equal(probeCalls, 1);
    assert.equal(liveSnap.coverage, "live_quota");
    assert.equal(liveSnap.planLabel, "旗舰版");
    assert.equal(liveSnap.accountLabel, "余闲");
    assert.equal(liveSnap.creditsBalance, "0 / 5,000");
    assert.equal(liveSnap.limitReached, true);
    assert.equal(liveSnap.usagePageUrl, "https://www.codebuddy.cn/profile/plan");
    assert.equal(liveService.getQuickHealth(provider, now).status, "rate_limited");
    assert.doesNotMatch(JSON.stringify(liveSnap), /secret-bearer-token|secret-refresh|u-live/);

    // 2. $wbEncrypted credentials gracefully degrade without calling remote probe
    writeFileSync(authPath, JSON.stringify({
      account: { uid: "u-enc", nickname: "加密用户", type: "personal" },
      auth: {
        accessToken: { $wbEncrypted: 1, scheme: "asym-v1", envelope: "enc-envelope" },
        domain: "www.codebuddy.ai",
        expiresAt: now + 3600_000,
      },
    }));
    let encryptedProbed = false;
    const encService = new RuntimeQuotaService({
      ...baseOptions,
      codebuddyProbeOverride: async () => {
        encryptedProbed = true;
        return null;
      },
    });
    const encSnap = await encService.getQuotaStatus(provider, { force: true });
    assert.equal(encryptedProbed, false);
    assert.equal(encSnap.coverage, "official_plan");
    assert.equal(encSnap.accountLabel, "加密用户");
    assert.equal(encSnap.usagePageUrl, "https://www.codebuddy.ai/profile/plan");
    assert.match(encSnap.note ?? "", /加密保护/);

    // 3. HTTP 401 unauthorized gracefully degrades with re-login hint AND syncs auth invalidation
    writeFileSync(authPath, JSON.stringify({
      account: { uid: "u-401", nickname: "失效账号", type: "personal" },
      auth: { accessToken: "revoked-tok", domain: "www.codebuddy.cn", expiresAt: now + 3600_000 },
    }));
    const authFailures = [];
    const unauthService = new RuntimeQuotaService({
      ...baseOptions,
      onAuthFailure: (p, detail) => {
        authFailures.push({ providerId: p.id, detail });
      },
      codebuddyProbeOverride: async () => ({ ok: false, reason: "unauthorized", httpStatus: 401 }),
    });
    const unauthSnap = await unauthService.getQuotaStatus(provider, { force: true });
    assert.equal(unauthSnap.coverage, "official_plan");
    assert.equal(unauthSnap.accountLabel, "失效账号");
    assert.match(unauthSnap.note ?? "", /已过期|已退出/);
    assert.equal(authFailures.length, 1);
    assert.equal(authFailures[0].providerId, provider.id);
    assert.match(authFailures[0].detail ?? "", /已过期/);

    // 4. Non-official self-hosted domain skips remote probe to avoid sending Bearer token to third-party host
    writeFileSync(authPath, JSON.stringify({
      account: { uid: "u-priv", enterpriseId: "ent-priv", enterpriseName: "Private Co", type: "enterprise" },
      auth: { accessToken: "priv-tok", domain: "codebuddy.corp.internal", expiresAt: now + 3600_000 },
    }));
    let privProbed = false;
    const privService = new RuntimeQuotaService({
      ...baseOptions,
      codebuddyProbeOverride: async () => {
        privProbed = true;
        return null;
      },
    });
    const privSnap = await privService.getQuotaStatus(provider, { force: true });
    assert.equal(privProbed, false);
    assert.equal(privSnap.planLabel, "私有部署");
    assert.equal(privSnap.accountLabel, "Private Co");
    assert.match(privSnap.note ?? "", /自定义企业站点/);

    // 5. API Key mode skips local file & remote probe
    const apiKeyService = new RuntimeQuotaService({
      ...baseOptions,
      env: { CODEBUDDY_API_KEY: "cb-api-key-test" },
    });
    const apiSnap = await apiKeyService.getQuotaStatus(provider, { force: true });
    assert.equal(apiSnap.billingMode, "api_key");
    assert.equal(apiSnap.planLabel, "API 按量");

    // 6. Logout marker -> local_only + login hint
    writeFileSync(`${authPath}.logged-out`, "logged-out");
    const loggedOutService = new RuntimeQuotaService(baseOptions);
    const loggedOutSnap = await loggedOutService.getQuotaStatus(provider, { force: true });
    assert.equal(loggedOutSnap.coverage, "local_only");
    assert.equal(loggedOutSnap.planLabel, undefined);
    assert.match(loggedOutSnap.note ?? "", /尚未登录/);
    rmSync(`${authPath}.logged-out`, { force: true });

    // 7. Missing / in_memory sessions must NEVER call getAuthState (which could spawn codebuddy CLI)
    rmSync(authPath, { force: true });
    let authStateCalls = 0;
    const missingService = new RuntimeQuotaService({
      ...baseOptions,
      getAuthState: async () => {
        authStateCalls += 1;
        return { providerId: provider.id, status: "authenticated", checkedAt: now };
      },
    });
    const missingSnap = await missingService.getQuotaStatus(provider, { force: true });
    assert.equal(authStateCalls, 0);
    assert.equal(missingSnap.coverage, "local_only");

    const inMemService = new RuntimeQuotaService({
      ...baseOptions,
      getAuthState: async () => {
        authStateCalls += 1;
        return { providerId: provider.id, status: "authenticated", checkedAt: now };
      },
      env: { CODEBUDDY_CREDENTIALS_IN_MEMORY: "1" },
    });
    const inMemSnap = await inMemService.getQuotaStatus(provider, { force: true });
    assert.equal(authStateCalls, 0);
    assert.equal(inMemSnap.coverage, "official_plan");
    assert.match(inMemSnap.note ?? "", /内存/);

    // 8. Encrypted private-domain enterprise session takes private-host fallback ahead of public encrypted hint
    writeFileSync(authPath, JSON.stringify({
      account: { uid: "u-enc-priv", enterpriseId: "ent-priv", enterpriseName: "Private Co", type: "enterprise" },
      auth: {
        accessToken: { $wbEncrypted: 1, scheme: "asym-v1", envelope: "enc-priv" },
        domain: "codebuddy.corp.internal",
        expiresAt: now + 3600_000,
      },
    }));
    const encPrivService = new RuntimeQuotaService(baseOptions);
    const encPrivSnap = await encPrivService.getQuotaStatus(provider, { force: true });
    assert.equal(encPrivSnap.planLabel, "私有部署");
    assert.match(encPrivSnap.note ?? "", /自定义企业站点/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseCodeBuddyQuotaPayload masks raw PII in nickname, handles overage/tiny-positive credits, and prioritizes bonus reset over daily free", () => {
  const now = Date.parse("2026-12-28T10:00:00Z");

  // Raw email and phone inside nickname must be masked
  const emailNick = parseCodeBuddyQuotaPayload(
    { ok: true, kind: "personal", summary: { IsPaidUser: false, Packages: [] } },
    { nickname: "alice@example.com", tokenEncrypted: false, accessExpired: false, refreshUsable: true, authenticated: true },
    { now },
  );
  assert.equal(emailNick.accountLabel, "al***@example.com");

  const phoneNick = parseCodeBuddyQuotaPayload(
    { ok: true, kind: "personal", summary: { IsPaidUser: false, Packages: [] } },
    { nickname: "+86 139-1234-5678", tokenEncrypted: false, accessExpired: false, refreshUsable: true, authenticated: true },
    { now },
  );
  assert.equal(phoneNick.accountLabel, "+86****5678");

  // Overage in one package + bonus remaining + malformed zero-total row + daily-free vs bonus reset priority + fractional seconds
  const mixed = parseCodeBuddyQuotaPayload(
    {
      ok: true,
      kind: "personal",
      summary: {
        SubscriptionPackageCode: "constructor",
        IsPaidUser: true,
        Packages: [
          { PackageCode: "TCACA_code_002_AkiJS3ZHF5", CycleTotalCapacity: 1000, CycleRemainCapacity: 0, CycleUsedCapacity: 1500 },
          { PackageCode: "TCACA_code_028_NtpWi0jzXs", CycleTotalCapacity: 500, CycleRemainCapacity: 500, CycleUsedCapacity: 0 },
          { PackageCode: "malformed", CycleTotalCapacity: 0, CycleRemainCapacity: 999, CycleUsedCapacity: 0 },
        ],
      },
      packages: [
        { PackageCode: "TCACA_code_001_PqouKr6QWV", CycleEndTime: "2026-12-29 00:00:00.000" },
        { PackageCode: "TCACA_code_028_NtpWi0jzXs", CycleEndTime: "2027-01-20 00:00:00.500" },
      ],
    },
    undefined,
    { now, isOversea: false },
  );
  assert.equal(mixed.limitReached, undefined);
  assert.equal(mixed.creditsBalance, "500 / 1,500");
  assert.equal(mixed.windows[0]?.remaining, 500);
  assert.equal(mixed.windows[0]?.limit, 1500);
  assert.equal(mixed.windows[0]?.used, 1000);
  assert.equal(mixed.windows[0]?.remainingPercent, 33.3);
  assert.equal(mixed.windows[0]?.usedPercent, 66.7);
  assert.equal(mixed.windows[0]?.resetsAt, Date.parse("2027-01-20T00:00:00.500+08:00"));

  // Tiny positive remaining (1 / 10000) stays warning, NOT limit_reached
  const tiny = parseCodeBuddyQuotaPayload(
    {
      ok: true,
      kind: "personal",
      summary: {
        IsPaidUser: true,
        Packages: [{ PackageCode: "TCACA_code_002_AkiJS3ZHF5", CycleTotalCapacity: 10000, CycleRemainCapacity: 1 }],
      },
    },
    undefined,
    { now },
  );
  assert.equal(tiny.limitReached, undefined);
  assert.equal(tiny.windows[0]?.status, "warning");
});

test("probeCodeBuddyBilling enforces redirect:manual, skips fallback on 401, and falls back to copilot.tencent.com on 3xx/5xx/network", async () => {
  const session = {
    uid: "u-1",
    domain: "www.codebuddy.cn",
    accessToken: "tok-1",
    tokenEncrypted: false,
    accessExpired: false,
    refreshUsable: true,
    authenticated: true,
  };
  const endpoint = {
    apiOrigin: "https://www.codebuddy.cn",
    fallbackApiOrigin: "https://copilot.tencent.com",
    usagePageUrl: "https://www.codebuddy.cn/profile/plan",
    isOversea: false,
  };

  // 401 must NOT retry fallback origin
  const calls401 = [];
  const res401 = await probeCodeBuddyBilling(session, endpoint, 2000, async (url, init) => {
    calls401.push({ url: String(url), redirect: init?.redirect, auth: init?.headers?.Authorization });
    return new Response("", { status: 401 });
  });
  assert.equal(res401.ok, false);
  assert.equal(res401.reason, "unauthorized");
  assert.equal(calls401.length, 1);
  assert.equal(calls401[0]?.redirect, "manual");

  // 302 redirect on primary must NOT follow redirect; falls back to copilot.tencent.com and tolerates package detail failure
  const callsFallback = [];
  const resFallback = await probeCodeBuddyBilling(session, endpoint, 2000, async (url, init) => {
    const u = String(url);
    callsFallback.push({ url: u, redirect: init?.redirect });
    if (u.startsWith("https://www.codebuddy.cn/")) {
      return new Response("", { status: 302, headers: { location: "https://evil.example/sso" } });
    }
    if (u.endsWith("/get-user-resource-summary")) {
      return new Response(JSON.stringify({
        code: 0,
        data: { SubscriptionPackageName: "专业版", IsPaidUser: true, Packages: [{ CycleTotalCapacity: 100, CycleRemainCapacity: 80 }] },
      }), { status: 200 });
    }
    return new Response("upstream error", { status: 503 });
  });
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.kind, "personal");
  assert.ok(callsFallback.every((c) => c.redirect === "manual"));
  assert.equal(callsFallback[0]?.url, "https://www.codebuddy.cn/billing/meter/get-user-resource-summary");
  assert.equal(callsFallback[1]?.url, "https://copilot.tencent.com/billing/meter/get-user-resource-summary");

  // Enterprise endpoint uses /v2/billing/meter/get-enterprise-user-usage with enterprise headers
  let entHeaders = null;
  let entUrl = "";
  const resEnt = await probeCodeBuddyBilling(
    { ...session, enterpriseId: "ent-42" },
    endpoint,
    2000,
    async (url, init) => {
      entUrl = String(url);
      entHeaders = init?.headers;
      return new Response(JSON.stringify({ code: 0, data: { limitNum: -1 } }), { status: 200 });
    },
  );
  assert.equal(resEnt.ok, true);
  assert.equal(resEnt.kind, "enterprise");
  assert.equal(entUrl, "https://www.codebuddy.cn/v2/billing/meter/get-enterprise-user-usage");
  assert.equal(entHeaders["X-Enterprise-Id"], "ent-42");
  assert.equal(entHeaders["X-Tenant-Id"], "ent-42");
});
