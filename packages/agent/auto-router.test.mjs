import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  StickyTierTracker,
  buildDefaultEngineTierPlan,
  canDeepRetryRun,
  clampReasoningEffortForModel,
  classifyTaskComplexity,
  formatAutoTierPlanSummary,
  isEngineAutoPolicyEmpty,
  normalizeEngineAutoPolicy,
  providerSupportsAutoRouting,
  readAgentModelMode,
  readAgentReasoningEffort,
  resolveAutoRouteForTurn,
  resolveModelSupportedReasoningEfforts,
  stickyTierScopeKey,
} from "./auto-router.ts";
import { AgentEngine } from "./engine.ts";
import { piBudget } from "./pi-policy.ts";
import { KEYLINE_RUNTIME, KEYLINE_RUNTIME_ID, runtimeEngineKey } from "./runtime-catalog.ts";
import { draftPartnerLocally } from "./partner-architect.ts";
import { PartnerCreationService } from "./partner-creation.ts";
import { remoteWorkspaceArgs } from "./remote-workspace.ts";
import { buildSyncedAgentRuntimeOverride } from "./workspace-backup-v2.ts";
import { canonicalAgentProjection } from "./sync-conflicts.ts";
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
  // Failed / stopped / legacy (no routing) / normal fixed runs must NOT spam Deep Retry
  assert.equal(canDeepRetryRun({
    status: "failed",
    provider: keylineProvider,
    routing: { mode: "auto", tier: "fast" },
  }), false);
  assert.equal(canDeepRetryRun({
    status: "completed",
    provider: keylineProvider,
  }), false);
  assert.equal(canDeepRetryRun({
    status: "completed",
    provider: codexProvider,
    routing: { mode: "fixed", reasoningEffort: "medium", effortSource: "manual" },
  }), false);
  assert.equal(canDeepRetryRun({
    status: "completed",
    provider: codexProvider,
    routing: { mode: "fixed", reasoningEffort: "low", effortSource: "manual" },
  }), true);
});

test("Cold-start Claude & Gemini default tier plans work without live catalog", () => {
  const coldClaude = buildDefaultEngineTierPlan({ provider: claudeProvider });
  assert.equal(coldClaude.tiers.fast.model, "sonnet");
  assert.equal(coldClaude.tiers.fast.reasoningEffort, "low");
  assert.equal(coldClaude.tiers.standard.model, "sonnet");
  assert.equal(coldClaude.tiers.standard.reasoningEffort, "medium");
  assert.equal(coldClaude.tiers.deep.model, "opus");
  assert.equal(coldClaude.tiers.deep.reasoningEffort, "high");
  assert.equal(coldClaude.quickModeTarget?.model, "haiku");

  const geminiProvider = {
    id: "rt:gemini",
    name: "Gemini CLI",
    kind: "cli_process",
    preset: "gemini",
    command: "gemini",
    config: {},
    available: true,
    createdAt: 0,
    updatedAt: 0,
  };
  const coldGemini = buildDefaultEngineTierPlan({ provider: geminiProvider });
  assert.equal(coldGemini.tiers.fast.model, "gemini-2.5-flash");
  assert.equal(coldGemini.tiers.deep.model, "gemini-2.5-pro");
});

test("Direct chat uses 5m KV-cache stickiness with standalone simple topic-switch breakout, while Matter keeps 30m full stickiness", () => {
  const tracker = new StickyTierTracker();
  const directKey = stickyTierScopeKey({ channelId: "c-direct", agentId: "a1", providerId: "rt:codex" });
  const matterKey = stickyTierScopeKey({ channelId: "c-direct", agentId: "a1", taskScope: "task-1", providerId: "rt:codex" });
  const t0 = 10_000;
  tracker.record(directKey, "deep", t0, 5 * 60_000);
  tracker.record(matterKey, "deep", t0, 30 * 60_000);

  // 2 minutes later in Direct Chat: explicit standalone translation breaks out to fast
  const topicSwitch = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: "rt:codex", runtimeOverride: { modelMode: "auto" } },
    provider: codexProvider,
    engineKey: "preset:codex",
    prompt: "翻译成英文：今天天气真好",
    stickyTracker: tracker,
    stickyScopeKey: directKey,
    isTaskScope: false,
    now: t0 + 2 * 60_000,
  });
  assert.equal(topicSwitch.tier, "fast");
  assert.equal(topicSwitch.routing.stickyApplied, undefined);

  // 2 minutes later in Direct Chat: continuation followup stays deep
  const followup = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: "rt:codex", runtimeOverride: { modelMode: "auto" } },
    provider: codexProvider,
    engineKey: "preset:codex",
    prompt: "不对，换方案B继续改一下",
    stickyTracker: tracker,
    stickyScopeKey: directKey,
    isTaskScope: false,
    now: t0 + 2 * 60_000,
  });
  assert.equal(followup.tier, "deep");
  assert.equal(followup.routing.stickyApplied, true);

  // 6 minutes later in Direct Chat: 5m TTL expired -> drops back to fast
  const afterDirectTtl = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: "rt:codex", runtimeOverride: { modelMode: "auto" } },
    provider: codexProvider,
    engineKey: "preset:codex",
    prompt: "继续润色一下这句话",
    stickyTracker: tracker,
    stickyScopeKey: directKey,
    isTaskScope: false,
    now: t0 + 6 * 60_000,
  });
  assert.equal(afterDirectTtl.tier, "fast");

  // 15 minutes later in Matter scope: still sticky (30m TTL) even for simple prompt
  const matterStillSticky = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: "rt:codex", runtimeOverride: { modelMode: "auto" } },
    provider: codexProvider,
    engineKey: "preset:codex",
    prompt: "翻译成英文：今天天气真好",
    stickyTracker: tracker,
    stickyScopeKey: matterKey,
    isTaskScope: true,
    now: t0 + 15 * 60_000,
  });
  assert.equal(matterStillSticky.tier, "deep");
  assert.equal(matterStillSticky.routing.stickyApplied, true);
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

test("Cross-engine failover isolates primary Auto reasoningEffort and routing metadata", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-auto-failover-"));
  const store = new AgentStore(dir);
  const attempts = [];
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  engine.adapterFor = () => ({
    kind: "cli_process",
    probe: async () => ({ available: true }),
    run: async (request, emit) => {
      attempts.push({
        providerId: request.provider.id,
        reasoningEffort: request.reasoningEffort,
      });
      if (request.provider.id === "rt:codex") {
        emit({ type: "rate_limit", windows: [], limitReached: true, message: "HTTP 429 rate limit exceeded" });
        emit({ type: "failed", error: "HTTP 429 rate limit exceeded" });
        return;
      }
      emit({ type: "text_delta", text: "backup ok" });
      emit({ type: "completed", finalText: "backup ok" });
    },
  });
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const codex = store.workspace.upsertProvider({
    id: "rt:codex",
    name: "Codex CLI",
    kind: "cli_process",
    preset: "codex",
    command: "codex",
    config: {},
    available: true,
  });
  const backup = store.workspace.upsertProvider({
    id: "rt:backup",
    name: "Backup Custom CLI",
    kind: "cli_process",
    preset: "custom",
    command: "backup-cli",
    config: {},
    available: true,
  });
  await engine.handle("runtime_pool_settings_update", {
    engineKey: runtimeEngineKey(codex),
    failoverPolicy: {
      backupEngineKeys: [runtimeEngineKey(backup)],
    },
  });
  const agent = store.workspace.upsertAgent({
    name: "故障转移测试伙伴",
    runtimeProviderId: "rt:codex",
    runtimeOverride: { modelMode: "auto" },
  });
  const channel = store.workspace.createChannel({
    kind: "direct",
    title: "Failover 测试",
    primaryAgentId: agent.id,
  });

  const receipt = await engine.handle("send", {
    requestId: "auto-failover-1",
    text: "帮我翻译成英文：你好",
    channelId: channel.id,
    agentId: agent.id,
  });
  const run = await waitForRunComplete(engine, channel.id, receipt.runId);
  assert.equal(run.status, "completed", `run failed: ${run.error}; attempts=${JSON.stringify(attempts)}`);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].providerId, "rt:codex");
  assert.equal(attempts[0].reasoningEffort, "low");
  assert.equal(attempts[1].providerId, "rt:backup");
  // Backup custom engine does not support reasoningEffort and is a different engine -> must NOT inherit Codex's Auto effort
  assert.equal(attempts[1].reasoningEffort, undefined);
  assert.equal(run.runtimeProviderId, "rt:backup");
  assert.equal(run.routing, undefined);
});

test("PartnerCreationManager sanitizes __auto__ sentinel and persists modelMode cleanly", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-pc-auto-"));
  const store = new AgentStore(dir);
  t.after(() => {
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
  const org = store.workspace.listOrganizations()[0] ?? store.workspace.upsertOrganization({
    name: "测试组织",
    slug: "test-org",
  });
  const channel = store.workspace.listChannels()[0] ?? store.workspace.createChannel({
    orgId: org.id,
    kind: "direct",
    title: "建伙伴测试",
  });
  let checkedModel = "UNSET";
  const savedAgents = [];
  const mgr = new PartnerCreationService({
    store,
    publish: () => {},
    saved: (agent) => savedAgents.push(agent),
    checkRuntime: async (_id, model) => {
      checkedModel = model;
      return {};
    },
    generate: async () => ({ text: null }),
  });

  const localDraft = draftPartnerLocally("帮我建一个测试伙伴", [], []);
  const task = store.background.createPartnerCreationTask({
    requestId: "pc-auto-sanitize",
    orgId: org.id,
    title: "创建伙伴",
    text: "帮我建一个测试伙伴",
    channelId: channel.id,
    taskKind: "matter",
  }, Date.now(), {
    phase: "draft",
    revision: 1,
    startedAt: Date.now(),
    runtimeProviderId: "rt:codex",
    isFirstPartner: true,
    draft: localDraft,
  });

  // Even if a legacy caller passes "__auto__" directly as `model`, backend must sanitize it to modelMode: "auto"
  await mgr.action({
    taskId: task.id,
    revision: 1,
    action: "update",
    runtimeProviderId: "rt:codex",
    model: "__auto__",
  });
  assert.equal(checkedModel, undefined);
  const updated = store.background.task(task.id).partnerCreation;
  assert.equal(updated?.model, undefined);
  assert.equal(updated?.modelMode, "auto");

  await mgr.action({
    taskId: task.id,
    revision: updated.revision,
    action: "confirm",
  });
  assert.equal(savedAgents.length, 1);
  assert.equal(savedAgents[0].runtimeOverride?.model, undefined);
  assert.equal(savedAgents[0].runtimeOverride?.modelMode, "auto");
});

test("Backup/sync override helpers preserve modelMode, reasoningEffort, autoBias, and device-local pinProviderSlot", () => {
  const autoSynced = buildSyncedAgentRuntimeOverride(
    { runtimeModelMode: "auto", runtimeAutoBias: "quality" },
    { pinProviderSlot: true, model: "stale-model" },
  );
  assert.deepEqual(autoSynced, { pinProviderSlot: true, modelMode: "auto", autoBias: "quality" });

  const fixedSynced = buildSyncedAgentRuntimeOverride(
    { runtimeModel: "claude-sonnet-4-6", runtimeReasoningEffort: "high" },
    { modelMode: "auto" },
  );
  assert.deepEqual(fixedSynced, { model: "claude-sonnet-4-6", reasoningEffort: "high" });

  // Canonical projection omits Auto fields when unset so existing synced agents keep identical hashes
  const legacyProj = canonicalAgentProjection({ name: "A", runtimeOverride: { model: "gpt-5.4" } });
  assert.equal("runtimeModelMode" in legacyProj, false);
  assert.equal("runtimeReasoningEffort" in legacyProj, false);
  const autoProj = canonicalAgentProjection({ name: "A", runtimeOverride: { modelMode: "auto", reasoningEffort: "high" } });
  assert.equal(autoProj.runtimeModelMode, "auto");
  assert.equal(autoProj.runtimeReasoningEffort, "high");
});

test("remoteWorkspaceArgs normalizes autoTierOverride and allows matter_retry_with_runtime deepRetry", () => {
  const validSend = remoteWorkspaceArgs("send", {
    requestId: "r1",
    text: "hi",
    autoTierOverride: "deep",
    reasoningEffort: "high",
  });
  assert.equal(validSend.autoTierOverride, "deep");
  assert.equal(validSend.reasoningEffort, "high");

  const invalidSend = remoteWorkspaceArgs("send", {
    requestId: "r2",
    text: "hi",
    autoTierOverride: "bogus",
    reasoningEffort: "bogus",
  });
  assert.equal(invalidSend.autoTierOverride, undefined);
  assert.equal(invalidSend.reasoningEffort, undefined);

  const retryArgs = remoteWorkspaceArgs("matter_retry_with_runtime", {
    taskId: "t1",
    deepRetry: true,
    reasoningEffort: "xhigh",
    maliciousField: "drop-me",
  });
  assert.equal(retryArgs.deepRetry, true);
  assert.equal(retryArgs.reasoningEffort, "xhigh");
  assert.equal("maliciousField" in retryArgs, false);
});

test("matter_retry_with_runtime deepRetry omits reasoningEffort on non-effort engines (Gemini) and sandbox test honors Auto & reasoningEffort", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-r3-engine-"));
  const store = new AgentStore(dir);
  const seen = [];
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  engine.adapterFor = () => ({
    kind: "cli_process",
    probe: async () => ({ available: true }),
    run: async (request, emit) => {
      seen.push({
        providerId: request.provider.id,
        model: request.agent.runtimeOverride?.model,
        reasoningEffort: request.reasoningEffort,
        quickMode: request.quickMode,
      });
      emit({ type: "text_delta", text: "ok" });
      emit({ type: "completed", finalText: "ok" });
    },
  });
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  store.workspace.upsertProvider({
    id: "rt:gemini",
    name: "Gemini CLI",
    kind: "cli_process",
    preset: "gemini",
    command: "gemini",
    config: {},
    available: true,
  });
  store.workspace.upsertProvider({
    id: "rt:claude",
    name: "Claude Code",
    kind: "cli_process",
    preset: "claude",
    command: "claude",
    config: {},
    available: true,
  });
  const geminiAgent = store.workspace.upsertAgent({
    name: "Gemini 伙伴",
    runtimeProviderId: "rt:gemini",
    runtimeOverride: { modelMode: "auto" },
  });
  const claudeAgent = store.workspace.upsertAgent({
    name: "Claude 伙伴",
    runtimeProviderId: "rt:claude",
    runtimeOverride: { model: "sonnet" },
  });
  const channel = store.workspace.createChannel({
    kind: "direct",
    title: "R3 测试",
    primaryAgentId: geminiAgent.id,
  });

  // 1) Gemini Matter deepRetry must NOT persist reasoningEffort: "xhigh"
  const matter = store.createBackgroundTask({
    requestId: "r3-gemini-matter",
    title: "Gemini 任务",
    text: "总结一下",
    channelId: channel.id,
    assigneeAgentId: geminiAgent.id,
    ownerAgentId: geminiAgent.id,
    taskKind: "matter",
  });
  store.updateMatterMeta(matter.id, { status: "completed", finishedAt: Date.now() });
  await engine.handle("matter_retry_with_runtime", { taskId: matter.id, deepRetry: true });
  const followups = store.background.listFollowupsForMatter(matter.id);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].reasoningEffort, undefined);

  // 2) Sandbox test switching from pinned Sonnet to Auto on a complex prompt routes to Opus + high (not stale Sonnet!)
  const sandboxRes = await engine.handle("partner_sandbox_test", {
    agentId: claudeAgent.id,
    runtimeProviderId: "rt:claude",
    runtimeModel: "",
    modelMode: "auto",
    prompt: "请重构跨模块并发调度架构，排查潜在死锁并给出迁移方案",
  });
  assert.equal(sandboxRes.output, "ok");
  assert.equal(sandboxRes.model, "opus");
  const lastSandbox = seen[seen.length - 1];
  assert.equal(lastSandbox.model, "opus");
  assert.equal(lastSandbox.reasoningEffort, "high");
});

test("resolveModelSupportedReasoningEfforts, clamping, white-box tier summary, and partner autoBias work per model", () => {
  const keylineCatalog = {
    providerId: KEYLINE_RUNTIME_ID,
    source: "builtin_catalog",
    configuredDefault: "deepseek-flash",
    autoTiers: { fast: "deepseek-flash", standard: "deepseek-flash", deep: "deepseek-v4-pro" },
    models: [
      { id: "deepseek-flash", displayName: "DeepSeek Flash", supportsReasoning: true, supportedReasoningEfforts: ["off", "low", "medium", "high"] },
      { id: "deepseek-v4-pro", displayName: "DeepSeek V4 Pro", supportsReasoning: true, supportedReasoningEfforts: ["off", "low", "medium", "high"] },
      { id: "plain-chat", displayName: "Plain Chat", supportsReasoning: false, supportedReasoningEfforts: [] },
    ],
  };

  // Non-reasoning model on Keyline AI yields [] and omits reasoningEffort on resolveAutoRouteForTurn
  assert.deepEqual(
    resolveModelSupportedReasoningEfforts({ provider: keylineProvider, modelId: "plain-chat", catalog: keylineCatalog }),
    [],
  );
  const plainDecision = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: KEYLINE_RUNTIME_ID, runtimeOverride: { model: "plain-chat", reasoningEffort: "high" } },
    provider: keylineProvider,
    engineKey: "preset:keyline",
    catalog: keylineCatalog,
    prompt: "请重构跨模块并发调度架构",
  });
  assert.equal(plainDecision.model, "plain-chat");
  assert.equal(plainDecision.reasoningEffort, undefined);

  // Claude Haiku clamps xhigh -> high; Opus supports xhigh
  assert.deepEqual(
    resolveModelSupportedReasoningEfforts({ provider: claudeProvider, modelId: "haiku" }),
    ["low", "medium", "high"],
  );
  assert.equal(clampReasoningEffortForModel("xhigh", ["low", "medium", "high"]), "high");
  assert.deepEqual(
    resolveModelSupportedReasoningEfforts({ provider: claudeProvider, modelId: "opus" }),
    ["low", "medium", "high", "xhigh"],
  );

  // White-box summary exposes concrete tiers without "深度" / "思考深度" collision
  const claudeSummary = formatAutoTierPlanSummary({ provider: claudeProvider, locale: "zh" });
  assert.equal(claudeSummary, "轻 sonnet·简洁 · 常 sonnet·标准 · 复杂 opus·深入");
  const codexSummary = formatAutoTierPlanSummary({ provider: codexProvider, locale: "zh" });
  assert.equal(codexSummary, "引擎默认模型 · 轻 简洁 · 常 标准 · 复杂 深入");
  const keylineSummary = formatAutoTierPlanSummary({ provider: keylineProvider, catalog: keylineCatalog, locale: "zh" });
  assert.match(keylineSummary, /DeepSeek Flash/);
  assert.match(keylineSummary, /复杂 DeepSeek V4 Pro·深入/);

  // Partner-level autoBias overrides engine-level bias (score = 2: >=450 chars (+1) + coding keyword (+1) -> quality=deep, economy=standard)
  const borderPrompt = "请帮我排查这个接口的日志和异常状态，确认边界条件后整理清晰的修复步骤。".repeat(16);
  const economyPartner = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: KEYLINE_RUNTIME_ID, runtimeOverride: { modelMode: "auto", autoBias: "economy" } },
    provider: keylineProvider,
    engineKey: "preset:keyline",
    poolSettings: { version: 1, byPreset: {}, autoByEngine: { "preset:keyline": { bias: "quality" } } },
    catalog: keylineCatalog,
    prompt: borderPrompt,
  });
  const qualityPartner = resolveAutoRouteForTurn({
    agent: { runtimeProviderId: KEYLINE_RUNTIME_ID, runtimeOverride: { modelMode: "auto", autoBias: "quality" } },
    provider: keylineProvider,
    engineKey: "preset:keyline",
    poolSettings: { version: 1, byPreset: {}, autoByEngine: { "preset:keyline": { bias: "economy" } } },
    catalog: keylineCatalog,
    prompt: borderPrompt,
  });
  assert.equal(economyPartner.tier, "standard");
  assert.equal(qualityPartner.tier, "deep");
});
