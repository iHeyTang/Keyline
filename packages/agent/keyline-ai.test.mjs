import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { KeylineCloudService } from "./keyline-cloud.ts";
import { KeylineAiAdapter, keylineProvider } from "./keyline-ai.ts";
import { KEYLINE_RUNTIME_ID, KEYLINE_AI_MODEL } from "./runtime-catalog.ts";
import { resolveSystemAssistantRuntime } from "./system-assistant.ts";
import { buildUnifiedMemoryPrompt, buildTurnRelevantMemoryHint } from "./unified-memory.ts";
import { evaluatePartnerEngineConsistency } from "./engine-consistency.ts";
import { piCapabilities, piAutonomy } from "./pi-context.ts";
import { buildAutonomyProtocolLines } from "./autonomy-protocol.ts";

function freshStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ai-account-"));
  const store = new AgentStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

async function signedIn(t, fetchImpl) {
  const store = freshStore(t);
  const serverUrl = "https://cloud.test";
  const user = { id: "test-1", email: "user@example.invalid" };
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user });
  const tokens = { accessToken: "test-1", refreshToken: "rotate", expiresAt: Date.now() + 3600000 };
  let value = JSON.stringify({ ...tokens, userId: user.id, deviceId: "device", serverUrl });
  const cloud = new KeylineCloudService({
    store, fetchImpl,
    secrets: {
      get: async () => value,
      set: async (_, v) => { value = v; },
      delete: async () => { value = null; },
    },
  });
  t.after(() => cloud.close());
  // Load the saved login without starting a WebSocket.
  await cloud.getValidAccessToken();
  return cloud;
}

test("Keyline AI runs only on explicit selection and has no fabricated models before login", async t => {
  const store = freshStore(t);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const builtin = engine.handle("runtime_providers_list", {}).find(p => p.id === KEYLINE_RUNTIME_ID);
    assert.equal(builtin.available, false);
    const target = { providerId: KEYLINE_RUNTIME_ID };
    const [auth] = await engine.handle("runtime_auth_status", target);
    assert.equal(auth.status, "unauthenticated");
    const catalog = await engine.handle("runtime_models", target);
    assert.deepEqual(catalog.models, []);
    await assert.rejects(engine.handle("runtime_keyline_model_set", { model: "any" }), /登录/);
    assert.throws(() => engine.handle("runtime_provider_delete", { id: KEYLINE_RUNTIME_ID }), /不能删除/);
    assert.throws(() => engine.handle("runtime_provider_upsert", { ...builtin, command: "untrusted" }), /账号管理/);
    assert.throws(() => engine.handle("runtime_slot_delete", target), /不能删除/);
    const providers = [keylineProvider(true)];
    assert.equal(resolveSystemAssistantRuntime({ settings: {}, providers }).provider, null);
    assert.equal(resolveSystemAssistantRuntime({ settings: target, providers }).provider.id, KEYLINE_RUNTIME_ID);
  } finally {
    engine.close();
  }
});

test("Keyline AI retries only rejected authentication, reusing the request ID and version headers", async t => {
  const attempts = [];
  const cloud = await signedIn(t, async (url, init) => {
    if (url.endsWith("/auth/refresh")) return Response.json({
      user: { id: "test-1" }, device: { deviceId: "device" },
      tokens: { accessToken: "test-2", refreshToken: "rotated", expiresAt: Date.now() + 3600000 },
    });
    assert.equal(url, "https://cloud.test/v1/ai/chat/completions");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers["x-keyline-client-kind"], "desktop");
    assert.ok(init.headers["x-keyline-client-version"]);
    assert.equal(init.body, "{}");
    attempts.push(init.headers);
    return attempts.length === 1
      ? Response.json({ code: "UNAUTHORIZED" }, { status: 401 })
      : Response.json({ code: "AI_BUSY" }, { status: 429 });
  });
  const res = await cloud.requestAi(cloud.getAiAccountId(), new AbortController().signal, "{}");
  assert.equal(res.status, 429);
  assert.deepEqual(attempts.map(h => h.authorization), ["Bearer test-1", "Bearer test-2"]);
  assert.ok(attempts[0]["idempotency-key"]);
  assert.equal(attempts[0]["idempotency-key"], attempts[1]["idempotency-key"]);
});

test("Revoked devices and stale accounts cannot continue Pi turns or refresh their token", async t => {
  let calls = 0;
  const cloud = await signedIn(t, async () => {
    calls++;
    return Response.json({ code: "DEVICE_REVOKED" }, { status: 401 });
  });
  const id = cloud.getAiAccountId();
  const signal = new AbortController().signal;
  await assert.rejects(cloud.requestAi("different", signal, "{}"), /登录已变更/);
  await assert.rejects(cloud.requestAi(id, signal, "{}"), /移除/);
  assert.equal(cloud.isSignedIn(), false);
  await assert.rejects(cloud.requestAi(id, signal, "{}"), /登录已变更/);
  assert.equal(calls, 1);
});

test("Media uses a fixed Cloud route and retains its request ID only within the authenticated login", async t => {
  const attempts = [];
  const user = { id: "test-1", email: "user@example.invalid" };
  const auth = (accessToken) => Response.json({
    user, device: { deviceId: "device" }, regionRouting: {},
    tokens: { accessToken, refreshToken: "rotated", expiresAt: Date.now() + 3600000 },
  });
  const cloud = await signedIn(t, async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/v1/meta/region") return Response.json({ ok: true, capabilities: ["seedream-image-v1"] });
    if (path === "/v1/auth/oauth/providers") return Response.json({ providers: [] });
    if (path === "/v1/auth/refresh") return auth("test-2");
    if (path === "/v1/auth/email/verify") return auth("test-3");
    if (path === "/v1/auth/logout") {
      assert.equal(cloud.getMediaAccountId(), undefined);
      return Response.json({ ok: true });
    }
    assert.equal(url, "https://cloud.test/v1/media/images");
    assert.equal(init.redirect, "error");
    attempts.push(init.headers);
    return Response.json({}, { status: attempts.length === 1 ? 401 : 200 });
  });
  cloud.refreshDevices = async () => {};
  cloud.connectRealtime = async () => {};
  const signal = new AbortController().signal;
  const submit = { kind: "generate", key: "test-key", body: "{}", source: "codex" };
  assert.equal(cloud.getMediaAccountId(), undefined);
  await cloud.fetchServerMeta();
  const account = cloud.getMediaAccountId();
  assert.ok(account);
  assert.equal((await cloud.requestMedia(account, signal, submit)).status, 200);
  assert.equal(cloud.getMediaAccountId(), account);
  assert.deepEqual(attempts.map(h => [h.authorization, h["idempotency-key"], h["x-keyline-media-source"]]), [
    ["Bearer test-1", "test-key", "codex"], ["Bearer test-2", "test-key", "codex"],
  ]);
  await assert.rejects(cloud.requestMedia(account, signal, { kind: "result", id: "../auth/me" }), /编号无效/);
  await cloud.logout();
  await cloud.verifyEmailCode({ email: user.email, code: "000000" });
  await cloud.fetchServerMeta();
  assert.ok(cloud.getMediaAccountId());
  assert.notEqual(cloud.getMediaAccountId(), account);
  await assert.rejects(cloud.requestMedia(account, signal, submit), /登录已变更/);
  assert.equal(attempts.length, 2);
});

for (const revoked of [false, true]) {
  test(`An old refresh ${revoked ? "failure" : "success"} cannot replace a new Keyline login`, async t => {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const oldUser = { id: "test-1", email: "user@example.invalid" };
    const newUser = { id: "test-2", email: "second@example.invalid" };
    const session = (user) => Response.json({ user, device: { deviceId: "device" }, regionRouting: {},
      tokens: { accessToken: user.id, refreshToken: "renewed", expiresAt: Date.now() + 3_600_000 } });
    const cloud = await signedIn(t, async url => {
      if (url.endsWith("/auth/refresh")) {
        started.resolve();
        return pending.promise;
      }
      if (url.endsWith("/auth/email/verify")) return session(newUser);
      throw new Error(`Unexpected fixture request ${url}`);
    });
    cloud.refreshDevices = async () => {};
    cloud.connectRealtime = async () => {};
    const oldRefresh = assert.rejects(cloud.refreshTokens());
    await started.promise;
    await cloud.verifyEmailCode({ email: newUser.email, code: "000000" });
    pending.resolve(revoked ? Response.json({ code: "DEVICE_REVOKED" }, { status: 401 }) : session(oldUser));
    await oldRefresh;
    assert.equal(cloud.getStatusSnapshot().user.id, newUser.id);
    assert.equal(await cloud.getValidAccessToken(), "test-2");
  });
}

test("Legacy request counts do not trigger quota exhaustion or a backup switch", async t => {
  let enabled = false, checks = 0;
  const cloud = await signedIn(t, async url => {
    checks++;
    assert.equal(url, "https://cloud.test/v1/ai/status");
    return Response.json({
      enabled, model: KEYLINE_AI_MODEL, limitTokens: 100000, remainingTokens: 85000,
      limitRequests: 100, remainingRequests: 0, resetsAt: Date.now() + 3600000,
    });
  });
  const adapter = new KeylineAiAdapter(cloud);
  assert.equal((await adapter.auth(true)).status, "unknown");
  enabled = true;
  const [a, b] = await Promise.all([adapter.auth(true), adapter.probe()]);
  assert.equal(a.status, "authenticated");
  assert.equal(b.available, true);
  assert.equal(checks, 2);
  const quota = await adapter.quota();
  assert.equal(quota.todayModelRequests, 100);
  assert.deepEqual(quota.windows.map(w => w.remainingPercent), [85]);
  assert.deepEqual(quota.windows.map(w => [w.limit, w.remaining, w.used]), [[100000, 85000, 15000]]);
  assert.deepEqual(quota.modelCatalog.models.map(m => m.id), [KEYLINE_AI_MODEL]);
  cloud.applyServerCompatibility({ capabilities: ["sync"] });
  assert.equal((await adapter.probe()).available, false);
  assert.equal(checks, 3);
});

test("Pi compact policy omits local paths and defers long skill descriptions", () => {
  const skills = Array.from({ length: 100 }, (_, i) => ({
    id: "plugin-" + i, path: "/private/example/SKILL.md", description: "demo ".repeat(500),
  }));
  const context = piCapabilities(skills, "owner").join("\n");
  assert.ok(context.length < 2500);
  assert.ok(!context.includes("/private/"));
  assert.match(context, /skill_read/);
  assert.match(piCapabilities([], "trusted_external").join("\n"), /禁止访问/);
  const full = buildAutonomyProtocolLines({ mode: "matter_owner", trustScope: "owner" }).join("\n");
  const brief = piAutonomy("matter_owner", "owner", false).join("\n");
  assert.ok(brief.length < full.length / 2);
  assert.match(brief, /boss_ask_decision/);
  assert.match(brief, /Markdown 表格\/Table.*Timeline\/Callout.*少量状态用 KeyValue.*仅折叠次要明细.*Card.*仅整件任务闭环才用 closeMatter/);
  assert.doesNotMatch(brief, /状态分组用 KeyValue\(layout:"list"\)/);
  assert.match(piAutonomy("foreground_chat", "owner", false).join("\n"), /按内容选表格或合适组件/);
  assert.doesNotMatch(piAutonomy("matter_owner", "owner", true).join("\n"), /KeyValue|Table|Timeline|closeMatter/);
});

test("Compact memory budget still returns relevant older items, isolated by trust", () => {
  const base = {
    agent: { id: "partner", memoryMode: "shared_global", mcpPolicy: { memoryRead: true } },
    channelId: "chat", provider: keylineProvider(true), trustScope: "owner", compact: true,
    query: "tangerine", stableOrder: true, memoryUpdatesPath: "",
    memories: Array.from({ length: 10 }, (_, i) => ({
      scope: "global", key: "k" + i, value: i === 7 ? "tangerine" : "item " + i, updatedAt: 20 - i,
    })),
  };
  const prefix = buildUnifiedMemoryPrompt(base).join("\n");
  assert.match(prefix, /item 5/);
  assert.doesNotMatch(prefix, /item 6|tangerine/);
  assert.match(buildTurnRelevantMemoryHint(base), /tangerine/);
  assert.equal(buildTurnRelevantMemoryHint({ ...base, trustScope: "trusted_external" }), undefined);
});

test("A synced partner using Keyline AI never asks to install the external Pi CLI", () => {
  const report = evaluatePartnerEngineConsistency({
    agent: { id: "partner", name: "test", runtimeProviderId: KEYLINE_RUNTIME_ID },
    localProviders: [], remoteDevices: [],
  });
  assert.equal(report.canInstallLocally, false);
  assert.equal(report.primaryPreset, "keyline");
  assert.match(report.message, /登录 Keyline/);
});

test("Cloud catalog preferences survive a reset, reject retired models and never expose gateway routes", async t => {
  const def = { id: "studio-vision", displayName: "Studio", supportsImages: true, supportsReasoning: false, upstream: "sensitive/mapping" };
  const text = { ...def, id: "text-v2", displayName: "Text", supportsImages: false };
  const status = { enabled: true, model: def.id, models: [def, text], usedTokens: 260, limitTokens: 250,
    remainingTokens: 0, usedRequests: 101, resetsAt: Date.now() + 50000 };
  const cloud = await signedIn(t, () => Response.json(status));
  const saved = new Map();
  const adapter = new KeylineAiAdapter(cloud, { read: key => saved.get(key), write: (key,value) => saved.set(key,value) });
  const initial = await adapter.models();
  assert.equal(initial.configuredDefault, def.id);
  assert.equal(initial.models[0].displayName, "Studio");
  assert.doesNotMatch(JSON.stringify(initial), /sensitive|upstream/);
  const quota = await adapter.quota();
  assert.equal(quota.todayModelRequests, 101);
  assert.deepEqual(quota.windows.map(w => [w.id,w.used,w.status]), [["daily-tokens",260,"limit_reached"]]);
  await assert.rejects(adapter.setPreferredModel("not-listed"), /模型不可用/);
  await adapter.setPreferredModel(text.id);
  adapter.reset();
  assert.equal((await adapter.models()).configuredDefault, text.id);
  status.models = [def];
  assert.equal((await adapter.models(true)).preferredModel, text.id);
  await assert.rejects(adapter.run({ provider: keylineProvider(true), agent: {} }, () => {}), /已不可用/);
  assert.equal((await adapter.setPreferredModel("")).configuredDefault, def.id);
  for (const invalid of [[def, def], [text], [{ ...def, id: "../anything" }], [], [null]]) {
    status.models = invalid;
    assert.equal((await adapter.auth(true)).status, "unknown");
    assert.deepEqual((await adapter.models()).models, []);
  }
});

test("A cloud response arriving after an account change cannot save model preferences", async () => {
  let current = "A", release;
  const cloud = { getAiAccountId: () => current, supports: () => true, requestAi: () => new Promise(r => { release = r; }) };
  const adapter = new KeylineAiAdapter(cloud, { read: () => null, write: () => assert.fail("stale write") });
  const pending = adapter.setPreferredModel("m");
  current = "B";
  release(Response.json({ enabled:true, model:"m", limitTokens:10, remainingTokens:5, usedRequests:1, resetsAt:Date.now()+50000 }));
  await assert.rejects(pending, /登录/);
});

test("weekly AI quota is available before first use and independent of personal cloud", async t => {
  let resetsAt = null;
  const cloud = await signedIn(t, async (url, init) => {
    assert.equal(url, "https://cloud.test/v1/ai/status");
    assert.equal(init.headers["x-keyline-ai-period-days"], "7");
    return Response.json({
      enabled: true, model: KEYLINE_AI_MODEL, limitTokens: 700, remainingTokens: resetsAt ? 630 : 700,
      usedRequests: resetsAt ? 1 : 0, resetsAt, resetPeriodDays: 7,
    });
  });
  await cloud.handleWsMessage(JSON.stringify({
    type: "welcome", capabilities: ["ai.chat.v1", "personal_cloud.v1"], personalCloudEnabled: false,
  }));
  assert.equal(cloud.getStatusSnapshot().personalCloudEnabled, false);
  assert.equal(cloud.canUsePersonalCloud(), false);
  await assert.rejects(
    cloud.uploadRelayAttachment({ targetDeviceId: "dev-1", filename: "a.txt", mimeType: "text/plain", data: Buffer.from("hi") }),
    /开通个人云服务/,
  );
  const ai = new KeylineAiAdapter(cloud);
  const first = await ai.quota();
  assert.equal(first.coverage, "live_quota");
  assert.equal(first.windows[0].id, "weekly-tokens");
  assert.equal(first.windows[0].windowMinutes, 10080);
  assert.equal(first.windows[0].resetsAt, undefined);
  assert.equal(first.windows[0].remainingPercent, 100);
  resetsAt = Date.now() + 604800000;
  await ai.auth(true);
  const current = await ai.quota();
  assert.equal(current.windows[0].resetsAt, resetsAt);
  assert.equal(current.windows[0].remainingPercent, 90);
  await cloud.handleWsMessage(JSON.stringify({ type: "pong", personalCloudEnabled: true }));
  assert.ok(cloud.canUsePersonalCloud());
  await cloud.handleWsMessage(JSON.stringify({ type: "pong", personalCloudEnabled: false }));
  assert.equal(cloud.canUsePersonalCloud(), false);
  await cloud.handleWsMessage(JSON.stringify({ type: "pong", personalCloudEnabled: true }));
  assert.ok(cloud.canUsePersonalCloud());
});

test("prepaid pay-as-you-go AI status exposes balance and optional free trial even when free quota is zero", async t => {
  let payload = {
    enabled: true,
    billingModel: "prepaid_payg",
    model: KEYLINE_AI_MODEL,
    limitTokens: 50_200_000,
    usedTokens: 100_000,
    remainingTokens: 50_100_000,
    usedRequests: 4,
    resetsAt: null,
    resetPeriodDays: 7,
    prepaid: {
      balanceTokens: 50_000_000,
      balanceCny: 50,
      paidTokens: 45_000_000,
      paidCny: 45,
      bonusTokens: 5_000_000,
      bonusCny: 5,
      expiringBonusTokens: 5_000_000,
      nextBonusExpiresAt: Date.now() + 86_400_000,
    },
    freeAllowance: {
      enabled: true,
      limitTokens: 200_000,
      usedTokens: 100_000,
      remainingTokens: 100_000,
      remainingPercent: 50,
      resetPeriodDays: 7,
      resetsAt: null,
    },
  };
  const cloud = await signedIn(t, async () => Response.json(payload));
  const ai = new KeylineAiAdapter(cloud);
  const first = await ai.quota();
  assert.equal(first.coverage, "live_quota");
  assert.equal(first.billingMode, "api_key");
  assert.equal(first.creditsBalance, "¥50.00");
  assert.equal(first.prepaid.paidCny, 45);
  assert.equal(first.prepaid.bonusCny, 5);
  assert.equal(first.freeAllowance.enabled, true);
  assert.equal(first.freeAllowance.remainingPercent, 50);

  // When Ops sets free trial to 0 and balance is empty, status stays valid and reports exhausted.
  payload = {
    ...payload,
    limitTokens: 0,
    usedTokens: 0,
    remainingTokens: 0,
    prepaid: {
      balanceTokens: 0, balanceCny: 0, paidTokens: 0, paidCny: 0,
      bonusTokens: 0, bonusCny: 0, expiringBonusTokens: 0, nextBonusExpiresAt: null,
    },
    freeAllowance: {
      enabled: false, limitTokens: 0, usedTokens: 0, remainingTokens: 0,
      remainingPercent: 0, resetPeriodDays: 7, resetsAt: null,
    },
  };
  const empty = await ai.quota();
  assert.equal(empty.coverage, "live_quota");
  assert.equal(empty.billingMode, "api_key");
  assert.equal(empty.creditsBalance, "¥0.00");
  assert.equal(empty.freeAllowance.enabled, false);
  assert.equal(empty.windows[0].status, "limit_reached");
});

test("KeylineAiAdapter retains currentCatalog across quota cache expiration, excludes deepseek from effort, and clears on reset", async t => {
  const payload = {
    enabled: true,
    model: "deepseek-flash",
    models: [
      { id: "deepseek-flash", displayName: "DeepSeek Flash", supportsImages: true, supportsReasoning: true },
      { id: "qwen-max-thinking", displayName: "Qwen Max", supportsImages: true, supportsReasoning: true },
      { id: "fast-plain", displayName: "Fast Plain", supportsImages: false, supportsReasoning: false },
    ],
    limitTokens: 1_000_000,
    usedTokens: 0,
    remainingTokens: 1_000_000,
    resetsAt: Date.now() + 86_400_000,
  };
  const cloud = await signedIn(t, async () => Response.json(payload));
  const ai = new KeylineAiAdapter(cloud);
  await ai.auth(true);
  const catalog = ai.currentCatalog();
  assert.equal(catalog?.models.length, 3);
  assert.deepEqual(catalog?.models.find(m => m.id === "deepseek-flash")?.supportedReasoningEfforts, []);
  assert.deepEqual(catalog?.models.find(m => m.id === "qwen-max-thinking")?.supportedReasoningEfforts, ["off", "low", "medium", "high"]);
  assert.deepEqual(catalog?.models.find(m => m.id === "fast-plain")?.supportedReasoningEfforts, []);

  // Simulate post-run quota cache clear (`finally { this.cached = undefined }`)
  ai.cached = undefined;
  assert.equal(ai.currentCatalog()?.configuredDefault, "deepseek-flash");

  // Explicit reset (sign-out / account switch) clears retained catalog
  ai.reset();
  assert.equal(ai.currentCatalog(), undefined);
});

test("KeylineAiAdapter quickMode reuses retained catalog without serial /v1/ai/status RTT and invalidates on 400", async t => {
  let statusCalls = 0;
  let chatCalls = 0;
  const payload = {
    enabled: true,
    model: "deepseek-flash",
    models: [
      { id: "deepseek-flash", displayName: "DeepSeek Flash", supportsImages: true, supportsReasoning: true },
    ],
    limitTokens: 1_000_000,
    usedTokens: 0,
    remainingTokens: 1_000_000,
    resetsAt: Date.now() + 86_400_000,
  };
  const cloud = await signedIn(t, async (url) => {
    if (url.endsWith("/v1/ai/status")) {
      statusCalls++;
      return Response.json(payload);
    }
    chatCalls++;
    if (chatCalls === 2) {
      return Response.json({ error: "retired" }, { status: 400 });
    }
    const body = 'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"deepseek-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"快答结果"},"finish_reason":null}]}\n\ndata: {"id":"1","object":"chat.completion.chunk","created":1,"model":"deepseek-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const ai = new KeylineAiAdapter(cloud);
  await ai.auth(true);
  assert.equal(statusCalls, 1);

  // Simulate post-run cache clear (`finally { this.cached = undefined }`)
  ai.cached = undefined;
  const events1 = [];
  await ai.run({
    runId: "q-1",
    channelId: "ch",
    cwd: "/tmp",
    taskDir: "/tmp",
    prompt: "hello",
    systemContext: "translate",
    attachments: [],
    quickMode: true,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    provider: keylineProvider(true),
    agent: { id: "a" },
  }, (e) => events1.push(e));
  assert.equal(statusCalls, 1, "quickMode must reuse retained catalog without blocking on /v1/ai/status");
  assert.equal(chatCalls, 1);
  assert.equal(events1.find((e) => e.type === "completed")?.finalText, "快答结果");

  // Second quickMode run hits 400 -> invalidates lastCatalogQuota so subsequent call refreshes
  const events2 = [];
  await ai.run({
    runId: "q-2",
    channelId: "ch",
    cwd: "/tmp",
    taskDir: "/tmp",
    prompt: "hello",
    systemContext: "translate",
    attachments: [],
    quickMode: true,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    provider: keylineProvider(true),
    agent: { id: "a" },
  }, (e) => events2.push(e));
  assert.equal(ai.currentCatalog(), undefined, "HTTP 400 must invalidate cached catalog");
});
