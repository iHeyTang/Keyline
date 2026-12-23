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
  parseAgyUsagePayload,
  parseClaudeAuthStatusPayload,
  parseCodexQuotaPayload,
  parseStreamRateLimitObject,
  resolveAgyFallbackModel,
  resolveAgyQuotaGroup,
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

test("RuntimeQuotaService isolates Antigravity Claude/GPT vs Gemini quota pools, handles expired windows without cross-group bleed, and refreshes missing target group", async () => {
  let now = Date.parse("2026-12-21T06:00:00Z");
  const agyProvider = {
    id: "rt:agy",
    name: "Antigravity CLI",
    kind: "cli_process",
    preset: "agy",
    command: "agy",
    available: true,
    config: { model: "gemini-2.5-pro" },
    createdAt: now,
    updatedAt: now,
  };
  const explicitSettings = {
    failoverByEngine: {
      "preset:agy": { backupEngineKeys: [], sameEngineFallbackModel: "gemini-2.5-pro", reservePercent: 0 },
    },
  };
  const sameGroupSettings = {
    failoverByEngine: {
      "preset:agy": { backupEngineKeys: [], sameEngineFallbackModel: "claude-opus-4-6", reservePercent: 0 },
    },
  };

  assert.equal(resolveAgyQuotaGroup("claude-sonnet-4-5"), "Claude/GPT");
  assert.equal(resolveAgyQuotaGroup("gemini-2.5-pro"), "Gemini");
  // Unconfigured policy must never auto-pick a same-engine fallback model
  assert.equal(resolveAgyFallbackModel(agyProvider, "claude-sonnet-4-5"), undefined);
  assert.equal(resolveAgyFallbackModel(agyProvider, "claude-sonnet-4-5", { failoverByEngine: {} }), undefined);
  // Explicit cross-group configuration resolves cleanly; same-group config is ignored
  assert.equal(resolveAgyFallbackModel(agyProvider, "claude-sonnet-4-5", explicitSettings), "gemini-2.5-pro");
  assert.equal(resolveAgyFallbackModel(agyProvider, "gemini-2.5-pro", explicitSettings), undefined);
  assert.equal(resolveAgyFallbackModel(agyProvider, "claude-sonnet-4-5", sameGroupSettings), undefined);

  let persistedState = null;
  let probeCalls = 0;
  let nextGeminiRemaining = 0.9;
  const makeService = () => new RuntimeQuotaService({
    getLocalUsageByProvider: () => ({}),
    loadPersistedState: () => persistedState,
    savePersistedState: (s) => { persistedState = s; },
    agyProbeOverride: async () => {
      probeCalls += 1;
      return {
        code: 0,
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    { id: "gemini-5h", window: "5h", remaining_fraction: nextGeminiRemaining, reset_time: new Date(now + 2 * 3600_000).toISOString() },
                  ],
                },
                {
                  name: "Claude and GPT models",
                  buckets: [
                    { id: "3p-5h", window: "5h", remaining_fraction: 0, reset_time: new Date(now + 5 * 3600_000).toISOString() },
                  ],
                },
              ],
            },
          },
        }),
        stderr: "",
      };
    },
    nowFn: () => now,
  });

  const service = makeService();
  await service.getQuotaStatus(agyProvider, { force: true });
  assert.equal(service.getQuickHealth(agyProvider, now, "claude-sonnet-4-5").status, "rate_limited");
  assert.equal(service.getQuickHealth(agyProvider, now, "gemini-2.5-pro").status, "ok");

  // Persisted group windows remain isolated across service restarts before next live probe
  const restarted = makeService();
  assert.equal(restarted.getQuickHealth(agyProvider, now, "claude-sonnet-4-5").status, "rate_limited");
  assert.equal(restarted.getQuickHealth(agyProvider, now, "gemini-2.5-pro").status, "ok");

  // Advance time past Gemini's 2h reset while Claude/GPT's 5h window is still rate_limited:
  // Gemini must NOT inherit Claude/GPT's exhausted window, and getFreshQuickHealth must refresh Gemini's real status.
  now += 3 * 3600_000;
  assert.equal(restarted.hasActiveAgyGroupRecord(agyProvider, "claude-sonnet-4-5", now), true);
  assert.equal(restarted.hasActiveAgyGroupRecord(agyProvider, "gemini-2.5-pro", now), false);
  assert.equal(restarted.getQuickHealth(agyProvider, now, "claude-sonnet-4-5").status, "rate_limited");
  assert.equal(restarted.getQuickHealth(agyProvider, now, "gemini-2.5-pro").status, "ok");

  const callsBeforeRefresh = probeCalls;
  nextGeminiRemaining = 0;
  const refreshedGemini = await restarted.getFreshQuickHealth(agyProvider, "gemini-2.5-pro");
  assert.equal(probeCalls, callsBeforeRefresh + 1);
  assert.equal(refreshedGemini.status, "rate_limited");

  const service2 = new RuntimeQuotaService({
    getLocalUsageByProvider: () => ({}),
    nowFn: () => now,
  });
  service2.recordRateLimitAlert("rt:agy", { message: "Claude 429", detectedAt: now }, 600_000, "Claude/GPT");
  assert.equal(service2.getQuickHealth(agyProvider, now, "claude-sonnet-4-5").status, "rate_limited");
  assert.equal(service2.getQuickHealth(agyProvider, now, "gemini-2.5-pro").status, "ok");

  service2.clearRateLimitAlert("rt:agy", "Gemini");
  assert.equal(service2.getQuickHealth(agyProvider, now, "claude-sonnet-4-5").status, "rate_limited");
});
