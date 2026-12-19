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

test("Keyline AI runs only on explicit selection and has a fixed provider + model", async t => {
  const store = freshStore(t);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const builtin = engine.handle("runtime_providers_list", {}).find(p => p.id === KEYLINE_RUNTIME_ID);
    assert.equal(builtin.available, false);
    const target = { providerId: KEYLINE_RUNTIME_ID };
    const [auth] = await engine.handle("runtime_auth_status", target);
    assert.equal(auth.status, "unauthenticated");
    const catalog = await engine.handle("runtime_models", target);
    assert.deepEqual(catalog.models.map(m => m.id), [KEYLINE_AI_MODEL]);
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

test("Built-in availability follows cloud capability, service and both account limits", async t => {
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
  assert.deepEqual(quota.windows.map(w => w.remainingPercent), [85, 0]);
  assert.equal(quota.windows[1].status, "limit_reached");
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
