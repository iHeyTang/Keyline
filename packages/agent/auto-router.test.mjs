import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  StickyTierTracker,
  buildDefaultEngineTierPlan,
  canDeepRetryRun,
  classifyTaskComplexity,
  isEngineAutoPolicyEmpty,
  normalizeEngineAutoPolicy,
  providerSupportsAutoRouting,
  readAgentModelMode,
  readAgentReasoningEffort,
  resolveAutoRouteForTurn,
  stickyTierScopeKey,
} from "./auto-router.ts";
import { AgentEngine } from "./engine.ts";
import { piBudget } from "./pi-policy.ts";
import { KEYLINE_RUNTIME, KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import { AgentStore } from "./store.ts";

const keylineProvider = {
  id: KEYLINE_RUNTIME_ID,
  name: KEYLINE_RUNTIME.name,
  kind: KEYLINE_RUNTIME.kind,
  preset: "keyline",
  command: KEYLINE_RUNTIME.command,
  config: {},
  available: true,
  createdAt: 0,
  updatedAt: 0,
};

const codexProvider = {
  id: "rt:codex",
  name: "Codex CLI",
  kind: "cli_process",
  preset: "codex",
  command: "codex",
  config: {},
  available: true,
  createdAt: 0,
  updatedAt: 0,
};

const claudeProvider = {
  id: "rt:claude",
  name: "Claude Code",
  kind: "cli_process",
  preset: "claude",
  command: "claude",
  config: {},
  available: true,
  createdAt: 0,
  updatedAt: 0,
};

const claudeCatalog = {
  providerId: "rt:claude",
  source: "live_cli",
  models: [
    { id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5" },
    { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" },
    { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
  ],
};

test("readAgentModelMode preserves legacy defaults while enabling auto for unpinned Keyline AI", () => {
  assert.equal(readAgentModelMode({ runtimeProviderId: KEYLINE_RUNTIME_ID }, keylineProvider), "auto");
  assert.equal(readAgentModelMode({ runtimeProviderId: "rt:codex" }, codexProvider), "default");
  assert.equal(
    readAgentModelMode({ runtimeProviderId: "rt:codex", runtimeOverride: { modelMode: "auto" } }, codexProvider),
    "auto",
  );
  assert.equal(
    readAgentModelMode({ runtimeProviderId: KEYLINE_RUNTIME_ID, runtimeOverride: { model: "deepseek-v4-pro" } }, keylineProvider),
    "fixed",
  );
  assert.equal(providerSupportsAutoRouting(keylineProvider), true);
  assert.equal(providerSupportsAutoRouting(codexProvider), true);
  assert.equal(providerSupportsAutoRouting(claudeProvider), true);
});

test("readAgentReasoningEffort unifies runtimeOverride and top-level AgentProfile field", () => {
  assert.equal(readAgentReasoningEffort({ runtimeOverride: { reasoningEffort: "high" } }), "high");
  assert.equal(readAgentReasoningEffort({ reasoningEffort: "medium" }), "medium");
  assert.equal(readAgentReasoningEffort({ runtimeOverride: { reasoningEffort: "low" }, reasoningEffort: "high" }), "low");
});

test("classifyTaskComplexity enforces Fail-Up guardrails for short coding/debug prompts", () => {
  const simpleTranslate = classifyTaskComplexity({
    prompt: "帮我把这句话翻译成英文：今天下午三点开会",
    attachmentCount: 0,
  });
  assert.equal(simpleTranslate.tier, "fast");
  assert.equal(simpleTranslate.reasonCode, "simple_qa");

  // Short debugging prompt in a writable code workspace MUST NOT drop to fast
  const shortDebug = classifyTaskComplexity({
    prompt: "为什么这个接口偶尔返回 500？",
    attachmentCount: 0,
    hasCodeWorkspace: true,
    readOnly: false,
  });
  assert.equal(shortDebug.tier, "standard");
  assert.equal(shortDebug.reasonCode, "coding_workspace");

  // Complex architecture / refactor prompt promotes directly to deep
  const complexArch = classifyTaskComplexity({
    prompt: "请重构跨模块并发调度架构，排查潜在死锁并给出迁移方案",
    attachmentCount: 0,
    hasCodeWorkspace: true,
  });
  assert.equal(complexArch.tier, "deep");
  assert.equal(complexArch.reasonCode, "complex_task");

  // piBudget stays consistent with classifyTaskComplexity
  assert.equal(piBudget({ prompt: "请重构跨模块并发调度架构，排查潜在死锁并给出迁移方案", attachments: [] }).thinking, true);
  assert.equal(piBudget({ prompt: "帮我翻译一下", quickMode: true, attachments: [] }).model, 1);
});

test("StickyTierTracker enforces monotonic upward stickiness and resets cleanly", () => {
  const tracker = new StickyTierTracker();
  const key = stickyTierScopeKey({ channelId: "c1", agentId: "a1", providerId: "rt:claude" });

  // First turn: deep
  const t1 = tracker.apply(key, "deep", 1_000);
  assert.deepEqual(t1, { tier: "deep", stickyApplied: false });
  tracker.record(key, "deep", 1_000);

  // Short followup 2 minutes later: raw classification looks like fast, sticky keeps deep
  const t2 = tracker.apply(key, "fast", 1_000 + 120_000);
  assert.deepEqual(t2, { tier: "deep", stickyApplied: true });

  // After 31 minutes idle TTL: resets cleanly back to fast
  const t3 = tracker.apply(key, "fast", 1_000 + 31 * 60_000);
  assert.deepEqual(t3, { tier: "fast", stickyApplied: false });

  // Explicit channel clear removes stickiness
  tracker.record(key, "deep", 1_000);
  tracker.clearChannel("c1", "a1");
  assert.deepEqual(tracker.apply(key, "fast", 2_000), { tier: "fast", stickyApplied: false });
});

test("Claude Code locked default uses Sonnet+low for fast chat (preserving resume/cache) and Haiku for quickMode", () => {
  const plan = buildDefaultEngineTierPlan({ provider: claudeProvider, catalog: claudeCatalog });
  assert.equal(plan.tiers.fast.model, "claude-sonnet-4-6");
  assert.equal(plan.tiers.fast.reasoningEffort, "low");
  assert.equal(plan.tiers.standard.model, "claude-sonnet-4-6");
  assert.equal(plan.tiers.standard.reasoningEffort, "medium");
  assert.equal(plan.tiers.deep.model, "claude-opus-4-6");
  assert.equal(plan.tiers.deep.reasoningEffort, "high");
  assert.equal(plan.quickModeTarget?.model, "claude-haiku-4-5");

  const quickDecision = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: "rt:claude", runtimeOverride: { modelMode: "auto" } },
    provider: claudeProvider,
    engineKey: "preset:claude",
    catalog: claudeCatalog,
    prompt: "翻译一下 hello",
    quickMode: true,
  });
  assert.equal(quickDecision.model, "claude-haiku-4-5");
  assert.equal(quickDecision.reasoningEffort, "low");
});

test("Codex Auto keeps default model unset (preserving session resume) and modulates reasoningEffort", () => {
  const fast = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: "rt:codex", runtimeOverride: { modelMode: "auto" } },
    provider: codexProvider,
    engineKey: "preset:codex",
    prompt: "帮我润色这句话",
  });
  assert.equal(fast.model, undefined);
  assert.equal(fast.reasoningEffort, "low");
  assert.equal(fast.routing.tier, "fast");

  const deepRetry = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: "rt:codex", runtimeOverride: { modelMode: "auto" } },
    provider: codexProvider,
    engineKey: "preset:codex",
    prompt: "帮我润色这句话",
    tierOverride: "deep",
    escalatedFromRunId: "run-123",
  });
  assert.equal(deepRetry.model, undefined);
  assert.equal(deepRetry.reasoningEffort, "xhigh");
  assert.equal(deepRetry.routing.mode, "manual_deep");
  assert.equal(deepRetry.routing.escalatedFromRunId, "run-123");
});

test("Keyline AI Auto uses Cloud autoTiers and degrades cleanly on single-model deployments", () => {
  const multi = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: KEYLINE_RUNTIME_ID },
    provider: keylineProvider,
    engineKey: "preset:keyline",
    cloudAutoTiers: { fast: "deepseek-flash", standard: "deepseek-flash", deep: "deepseek-v4-pro" },
    prompt: "请重构跨模块并发调度架构，排查死锁并设计迁移方案",
  });
  assert.equal(multi.model, "deepseek-v4-pro");
  assert.equal(multi.reasoningEffort, "high");
  assert.equal(multi.routing.mode, "auto");
  assert.equal(multi.routing.tier, "deep");

  // Single-model fallback modulates thinking level cleanly
  const singleFast = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: KEYLINE_RUNTIME_ID },
    provider: keylineProvider,
    engineKey: "preset:keyline",
    cloudAutoTiers: { fast: "deepseek-flash", standard: "deepseek-flash", deep: "deepseek-flash" },
    prompt: "翻译一下：你好世界",
  });
  assert.equal(singleFast.model, "deepseek-flash");
  assert.equal(singleFast.reasoningEffort, "off");

  const singleDeep = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: KEYLINE_RUNTIME_ID },
    provider: keylineProvider,
    engineKey: "preset:keyline",
    cloudAutoTiers: { fast: "deepseek-flash", standard: "deepseek-flash", deep: "deepseek-flash" },
    prompt: "请做完整的跨模块并发死锁根因分析与安全审计",
  });
  assert.equal(singleDeep.model, "deepseek-flash");
  assert.equal(singleDeep.reasoningEffort, "high");
});

test("normalizeEngineAutoPolicy & canDeepRetryRun behave consistently", () => {
  const policy = normalizeEngineAutoPolicy({
    bias: "quality",
    tiers: {
      fast: { model: "claude-haiku-4-5", reasoningEffort: "low" },
      deep: { reasoningEffort: "xhigh" },
    },
  });
  assert.equal(isEngineAutoPolicyEmpty(policy), false);
  assert.equal(policy.bias, "quality");
  assert.equal(policy.tiers?.fast?.model, "claude-haiku-4-5");
  assert.equal(isEngineAutoPolicyEmpty(normalizeEngineAutoPolicy({ bias: "balanced" })), true);

  assert.equal(canDeepRetryRun({
    status: "completed",
    provider: keylineProvider,
    routing: { mode: "auto", tier: "fast", reasoningEffort: "off" },
  }), true);
  assert.equal(canDeepRetryRun({
    status: "completed",
    provider: keylineProvider,
    routing: { mode: "manual_deep", tier: "deep", reasoningEffort: "high" },
  }), false);
  assert.equal(canDeepRetryRun({
    status: "running",
    provider: keylineProvider,
    routing: { mode: "auto", tier: "fast" },
  }), false);
});

async function waitForRunComplete(engine, channelId, runId, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = engine.snapshot(undefined, channelId);
    const run = snap.runs.find((r) => r.id === runId);
    if (run && run.status !== "running") return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

test("AgentEngine persists engine autoPolicy, records Run.routing provenance, and supports direct-chat agent_retry_deep + matter deepRetry", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-auto-router-"));
  const store = new AgentStore(dir);
  const seenRequests = [];
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  engine.adapterFor = () => ({
    kind: "cli_process",
    probe: async () => ({ available: true }),
    run: async (request, emit) => {
      seenRequests.push({
        prompt: request.prompt,
        model: request.agent.runtimeOverride?.model,
        reasoningEffort: request.reasoningEffort,
      });
      const text = `ok:${request.reasoningEffort ?? "none"}`;
      emit({ type: "text_delta", text });
      emit({ type: "completed", finalText: text });
    },
  });
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  store.workspace.upsertProvider({
    id: "rt:codex",
    name: "Codex CLI",
    kind: "cli_process",
    preset: "codex",
    command: "codex",
    config: {},
    available: true,
  });
  const agent = store.workspace.upsertAgent({
    name: "全能伙伴",
    runtimeProviderId: "rt:codex",
    runtimeOverride: { modelMode: "auto" },
  });
  const channel = store.workspace.createChannel({
    kind: "direct",
    title: "Auto 测试频道",
    primaryAgentId: agent.id,
  });

  // 1) Update engine autoPolicy via runtime_pool_settings_update and verify persistence
  const poolState = await engine.handle("runtime_pool_settings_update", {
    engineKey: "preset:codex",
    autoPolicy: {
      tiers: {
        fast: { reasoningEffort: "low" },
        deep: { model: "gpt-5.4", reasoningEffort: "high" },
      },
    },
  });
  assert.equal(poolState.settings.autoByEngine?.["preset:codex"]?.tiers?.deep?.model, "gpt-5.4");

  // 2) Send a lightweight direct-chat prompt -> Auto routes to fast + low effort and persists Run.routing
  const firstReceipt = await engine.handle("send", {
    requestId: "auto-e2e-1",
    text: "帮我翻译成英文：你好世界",
    channelId: channel.id,
    agentId: agent.id,
  });
  const firstRun = await waitForRunComplete(engine, channel.id, firstReceipt.runId);
  assert.equal(firstRun.status, "completed");
  assert.equal(firstRun.routing?.mode, "auto");
  assert.equal(firstRun.routing?.tier, "fast");
  assert.equal(firstRun.routing?.reasoningEffort, "low");
  assert.equal(seenRequests[0]?.reasoningEffort, "low");
  assert.equal(seenRequests[0]?.model, undefined);

  // 3) Trigger one-click direct-chat deep retry -> escalates to manual_deep + deep model + xhigh effort
  const retryReceipt = await engine.handle("agent_retry_deep", { runId: firstRun.id });
  const retryRun = await waitForRunComplete(engine, channel.id, retryReceipt.runId);
  assert.equal(retryRun.status, "completed");
  assert.equal(retryRun.routing?.mode, "manual_deep");
  assert.equal(retryRun.routing?.tier, "deep");
  assert.equal(retryRun.routing?.reasoningEffort, "xhigh");
  assert.equal(retryRun.routing?.escalatedFromRunId, firstRun.id);
  assert.equal(seenRequests[1]?.model, "gpt-5.4");
  assert.equal(seenRequests[1]?.reasoningEffort, "xhigh");

  // 4) Subsequent short followup in same channel honors monotonic sticky watermark (stays deep)
  const thirdReceipt = await engine.handle("send", {
    requestId: "auto-e2e-3",
    text: "润色一下这句话",
    channelId: channel.id,
    agentId: agent.id,
  });
  const thirdRun = await waitForRunComplete(engine, channel.id, thirdReceipt.runId);
  assert.equal(thirdRun.routing?.tier, "deep");
  assert.equal(thirdRun.routing?.stickyApplied, true);
  assert.equal(seenRequests[2]?.model, "gpt-5.4");

  // 5) Matter deepRetry via matter_retry_with_runtime (no engine switch required)
  const matter = store.createBackgroundTask({
    requestId: "auto-matter-root",
    title: "测试事项",
    text: "帮我总结这段会议记录",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
  });
  store.updateMatterMeta(matter.id, { status: "completed", finishedAt: Date.now() });
  const xray = await engine.handle("matter_retry_with_runtime", {
    taskId: matter.id,
    deepRetry: true,
  });
  assert.equal(xray.matter.task.id, matter.id);
  const followups = store.background.listFollowupsForMatter(matter.id);
  assert.ok(followups.length >= 1);
  assert.equal(followups[0].reasoningEffort, "xhigh");
});
