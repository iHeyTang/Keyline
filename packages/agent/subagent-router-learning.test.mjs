import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { KEYLINE_RUNTIME_ID, runtimeEngineKey } from "./runtime-catalog.ts";
import { AgentStore } from "./store.ts";
import { resolveSubagentRoute } from "./subagent-router.ts";
import {
  SUBAGENT_SCORER_HALF_LIFE_MS,
  buildSubagentArmKey,
  computeTimeDecayFactor,
  scoreAndSelectSubagentArm,
} from "./subagent-scorer.ts";
import {
  SubagentRoutingStore,
  SubagentTelemetryTracker,
  classifySubagentErrorKind,
  computeTierOverrideDirection,
} from "./subagent-telemetry.ts";
import { LATEST_LOCAL_SCHEMA_VERSION } from "./migrations/types.ts";
import { defaultTierForTaskKind, normalizeSubagentTaskKindArg } from "./subagent-tiers.ts";

function createTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-subagent-learning-"));
  const store = new AgentStore(dir);
  const extraStores = [];
  t.after(() => {
    for (const extra of extraStores) {
      try { extra.close(); } catch { /* ignore */ }
    }
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, trackStore: (s) => { extraStores.push(s); return s; } };
}

const CODEX_PROVIDER = {
  id: "rt:codex",
  name: "Codex CLI",
  preset: "codex",
  kind: "cli_process",
  command: "codex",
  available: true,
};

const CLAUDE_PROVIDER = {
  id: "rt:claude",
  name: "Claude Code",
  preset: "claude-code",
  kind: "cli_process",
  command: "claude",
  available: true,
};

const AGY_PROVIDER = {
  id: "rt:agy",
  name: "Antigravity",
  preset: "agy",
  kind: "acp_local",
  command: "agy",
  available: true,
};

const KEYLINE_PROVIDER = {
  id: KEYLINE_RUNTIME_ID,
  name: "Keyline AI",
  preset: "keyline",
  kind: "keyline_ai",
  command: "keyline",
  available: true,
};

const CATALOGS = {
  "rt:codex": {
    providerId: "rt:codex",
    source: "live_cli",
    configuredDefault: "gpt-5.3-codex",
    models: [
      { id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", isDefault: true, supportsReasoning: true, availableForAutoSelection: true },
      { id: "gpt-5-mini", displayName: "GPT-5 Mini", supportsReasoning: false, availableForAutoSelection: true },
    ],
  },
  "rt:claude": {
    providerId: "rt:claude",
    source: "live_cli",
    configuredDefault: "claude-sonnet-4-6",
    models: [
      { id: "claude-opus-4-6", displayName: "Claude Opus 4.6", supportsReasoning: true, availableForAutoSelection: true },
      { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", isDefault: true, supportsReasoning: true, availableForAutoSelection: true },
      { id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5", supportsReasoning: false, availableForAutoSelection: true },
    ],
  },
  "rt:agy": {
    providerId: "rt:agy",
    source: "live_cli",
    configuredDefault: "gemini-neon-medium",
    models: [
      { id: "gemini-neon-high", displayName: "Gemini Neon (High)", supportsReasoning: true, availableForAutoSelection: true },
      { id: "gemini-flash", displayName: "Gemini Flash", supportsReasoning: false, availableForAutoSelection: true },
    ],
  },
};

test("taskKind normalization and default tier inference", () => {
  assert.equal(normalizeSubagentTaskKindArg(undefined), "general");
  assert.equal(normalizeSubagentTaskKindArg("review"), "code_review");
  assert.equal(normalizeSubagentTaskKindArg("search"), "search_extract");
  assert.equal(normalizeSubagentTaskKindArg("debug"), "debug_root_cause");
  assert.equal(normalizeSubagentTaskKindArg("design"), "architecture_design");
  assert.equal(normalizeSubagentTaskKindArg("fix"), "code_edit");
  assert.throws(() => normalizeSubagentTaskKindArg("invalid_kind"), /taskKind/);

  assert.equal(defaultTierForTaskKind("search_extract"), "light");
  assert.equal(defaultTierForTaskKind("code_review"), "heavy");
  assert.equal(defaultTierForTaskKind("debug_root_cause"), "heavy");
  assert.equal(defaultTierForTaskKind("architecture_design"), "heavy");
  assert.equal(defaultTierForTaskKind("code_edit"), "balanced");
  assert.equal(defaultTierForTaskKind("general"), "balanced");
});

test("Phase 1 unified router: omits engine, filters unhealthy slots, prefers local over Keyline AI, and falls back to Keyline AI when local pool is empty", async (t) => {
  const { store } = createTempStore(t);

  // 1. Auto-route with healthy local pool: Keyline AI stays out of auto pool by default.
  const autoRoute = await resolveSubagentRoute({
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER, KEYLINE_PROVIDER],
    callerProvider: CLAUDE_PROVIDER,
    requestedTaskKind: "code_review",
    readOnly: true,
    statsLookup: store.subagentRouting,
    getProviderHealth: () => ({ status: "ok" }),
    getInFlightCount: () => 0,
    getSlotDefaults: () => ({}),
    getModelCatalog: async (id) => CATALOGS[id] ?? null,
    getKeylineCloudModels: async () => ({
      available: true,
      defaultModelId: "cloud-pro",
      models: [{ id: "cloud-pro", displayName: "Cloud Pro", supportsImages: false, supportsReasoning: true, tier: "heavy" }],
    }),
  });
  assert.equal(autoRoute.tier, "heavy");
  assert.equal(autoRoute.taskKind, "code_review");
  assert.equal(autoRoute.targetProvider.id, "rt:codex", "cross-engine diversity + heavy prior picks Codex over caller Claude");
  assert.notEqual(autoRoute.targetProvider.id, KEYLINE_RUNTIME_ID);

  // 2. When all local CLI/ACP engines are rate_limited, Keyline AI automatically steps in.
  const fallbackToKeyline = await resolveSubagentRoute({
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER, KEYLINE_PROVIDER],
    callerProvider: CLAUDE_PROVIDER,
    requestedTaskKind: "search_extract",
    readOnly: true,
    statsLookup: store.subagentRouting,
    getProviderHealth: () => ({ status: "rate_limited", detail: "429" }),
    getInFlightCount: () => 0,
    getSlotDefaults: () => ({}),
    getModelCatalog: async (id) => CATALOGS[id] ?? null,
    getKeylineCloudModels: async () => ({
      available: true,
      defaultModelId: "cloud-flash",
      models: [{ id: "cloud-flash", displayName: "Cloud Flash", supportsImages: false, supportsReasoning: false, tier: "light" }],
    }),
  });
  assert.equal(fallbackToKeyline.targetProvider.id, KEYLINE_RUNTIME_ID);
  assert.equal(fallbackToKeyline.model, "cloud-flash");

  // 3. Explicit model without engine automatically finds the owning ready provider.
  const modelOnly = await resolveSubagentRoute({
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER, AGY_PROVIDER],
    callerProvider: AGY_PROVIDER,
    requestedModel: "claude-opus-4-6",
    readOnly: true,
    statsLookup: store.subagentRouting,
    getProviderHealth: () => ({ status: "ok" }),
    getInFlightCount: () => 0,
    getSlotDefaults: () => ({}),
    getModelCatalog: async (id) => CATALOGS[id] ?? null,
  });
  assert.equal(modelOnly.targetProvider.id, "rt:claude");
  assert.equal(modelOnly.model, "claude-opus-4-6");
  assert.equal(modelOnly.routing.mode, "explicit");

  // 4. Write safety guardrail blocks ultra-weak haiku when readOnly: false even in auto mode.
  const writeLight = await resolveSubagentRoute({
    providers: [CLAUDE_PROVIDER],
    callerProvider: CLAUDE_PROVIDER,
    requestedTaskKind: "code_edit",
    requestedTier: "light",
    readOnly: false,
    statsLookup: store.subagentRouting,
    getProviderHealth: () => ({ status: "ok" }),
    getInFlightCount: () => 0,
    getSlotDefaults: () => ({ defaultModel: "claude-sonnet-4-6" }),
    getModelCatalog: async (id) => CATALOGS[id] ?? null,
  });
  assert.notEqual(writeLight.model, "claude-haiku-4-5", "ultra-weak haiku must never be selected for readOnly: false");

  // 5. Explicit-engine write mode fails closed when the target engine only offers ultra-weak models.
  await assert.rejects(
    () => resolveSubagentRoute({
      providers: [CLAUDE_PROVIDER],
      callerProvider: CODEX_PROVIDER,
      requestedEngine: "claude-code",
      requestedTaskKind: "code_edit",
      readOnly: false,
      statsLookup: store.subagentRouting,
      getProviderHealth: () => ({ status: "ok" }),
      getInFlightCount: () => 0,
      getSlotDefaults: () => ({ defaultModel: "claude-haiku-4-5" }),
      getModelCatalog: async () => ({
        providerId: "rt:claude",
        source: "live_cli",
        configuredDefault: "claude-haiku-4-5",
        models: [{ id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5", isDefault: true, availableForAutoSelection: true }],
      }),
    }),
    /可写子任务/,
  );
});

test("Phase 2 online scorer: time decay, quality floor demotion, circuit breaker, and heavy-write zero-exploration guardrail", () => {
  const now = 1_750_000_000_000;
  assert.ok(Math.abs(computeTimeDecayFactor(SUBAGENT_SCORER_HALF_LIFE_MS) - 0.5) < 1e-6);

  const armFastBad = buildSubagentArmKey("codex", "gpt-5.3-codex", "high");
  const armSolid = buildSubagentArmKey("claude-code", "claude-opus-4-6", "high");
  const armUntested = buildSubagentArmKey("antigravity", "gemini-neon-high", "high");

  const candidates = [
    {
      providerId: "rt:codex",
      engineKey: "codex",
      providerName: "Codex",
      model: "gpt-5.3-codex",
      reasoningEffort: "high",
      armKey: armFastBad,
      tier: "heavy",
      readOnly: false,
      resolutionSource: "heuristic",
      priorQuality: 0.75,
      healthStatus: "ok",
      inFlightCount: 0,
      isKeylineAI: false,
      isSameEngineAsCaller: false,
    },
    {
      providerId: "rt:claude",
      engineKey: "claude-code",
      providerName: "Claude",
      model: "claude-opus-4-6",
      reasoningEffort: "high",
      armKey: armSolid,
      tier: "heavy",
      readOnly: false,
      resolutionSource: "heuristic",
      priorQuality: 0.75,
      healthStatus: "ok",
      inFlightCount: 0,
      isKeylineAI: false,
      isSameEngineAsCaller: false,
    },
    {
      providerId: "rt:agy",
      engineKey: "antigravity",
      providerName: "Antigravity",
      model: "gemini-neon-high",
      reasoningEffort: "high",
      armKey: armUntested,
      tier: "heavy",
      readOnly: false,
      resolutionSource: "heuristic",
      priorQuality: 0.72,
      healthStatus: "ok",
      inFlightCount: 0,
      isKeylineAI: false,
      isSameEngineAsCaller: false,
    },
  ];

  // armFastBad has 5 fast runs but low quality (avg 0.35 -> shrunk below 0.75 heavy floor).
  // armSolid has 6 solid runs (avg quality 0.96).
  const statsMap = new Map([
    [armFastBad, {
      taskKind: "code_edit",
      tier: "heavy",
      readOnly: false,
      armKey: armFastBad,
      decayedN: 5,
      decayedQualitySum: 1.75,
      decayedSpeedSum: 5.0,
      decayedEfficiencySum: 5.0,
      decayedReworkSum: 3.0,
      rawRuns: 5,
      consecutiveFailures: 0,
      lastUpdatedAt: now - 60_000,
    }],
    [armSolid, {
      taskKind: "code_edit",
      tier: "heavy",
      readOnly: false,
      armKey: armSolid,
      decayedN: 6,
      decayedQualitySum: 5.76,
      decayedSpeedSum: 3.6,
      decayedEfficiencySum: 4.0,
      decayedReworkSum: 0,
      rawRuns: 6,
      consecutiveFailures: 0,
      lastUpdatedAt: now - 60_000,
    }],
  ]);

  const res = scoreAndSelectSubagentArm({
    candidates,
    statsLookup: { getExact: (_tk, _t, _ro, armKey) => statsMap.get(armKey) },
    taskKind: "code_edit",
    tier: "heavy",
    readOnly: false,
    nowMs: now,
  });
  assert.equal(res.selected.armKey, armSolid);
  assert.equal(res.selectionMode, "auto_exploit");
  // Heavy + write must have zero exploration bonus on every candidate.
  for (const b of res.ranked) {
    assert.equal(b.explorationBonus, 0);
  }
  const badBreakdown = res.ranked.find((b) => b.armKey === armFastBad);
  assert.equal(badBreakdown?.demotedReason, "quality_floor");

  // Circuit breaker demotes an actively cooling arm even if its prior was high.
  statsMap.set(armSolid, {
    ...statsMap.get(armSolid),
    consecutiveFailures: 3,
    cooldownUntil: now + 10 * 60_000,
  });
  const afterBreaker = scoreAndSelectSubagentArm({
    candidates,
    statsLookup: { getExact: (_tk, _t, _ro, armKey) => statsMap.get(armKey) },
    taskKind: "code_edit",
    tier: "heavy",
    readOnly: false,
    nowMs: now,
  });
  assert.equal(afterBreaker.selected.armKey, armUntested, "circuit-broken arm is bypassed immediately");
  assert.equal(afterBreaker.ranked.find((b) => b.armKey === armSolid)?.demotedReason, "circuit_breaker");
});

test("Phase 2 closed-loop telemetry: rework escalation, degenerate output, non-model error isolation, and automatic route shift", async (t) => {
  const { store } = createTempStore(t);
  const tracker = new SubagentTelemetryTracker(store.subagentRouting);
  const t0 = 1_750_000_000_000;

  // Non-model error classification check
  assert.equal(classifySubagentErrorKind("HTTP 429 rate limit exceeded"), "rate_limit");
  assert.equal(classifySubagentErrorKind("401 Unauthorized login required"), "auth");
  assert.equal(classifySubagentErrorKind("policy_denied readonly"), "policy");

  const codexEngineKey = runtimeEngineKey(CODEX_PROVIDER);
  const claudeEngineKey = runtimeEngineKey(CLAUDE_PROVIDER);

  // 1. Cancelled & rate_limit failures must NOT pollute arm stats.
  tracker.onSubagentFinished({
    scopeKey: "matter:m1",
    createdAt: t0,
    finishedAt: t0 + 1_000,
    parentRunId: "run:1",
    taskKind: "code_review",
    tier: "heavy",
    readOnly: true,
    selectionMode: "auto_exploit",
    providerId: "rt:codex",
    engineKey: codexEngineKey,
    model: "gpt-5.3-codex",
    reasoningEffort: "high",
    status: "cancelled",
    durationMs: 1_000,
    stepCount: 0,
    outputChars: 0,
    prompt: "Review auth.ts",
  });
  tracker.onSubagentFinished({
    scopeKey: "matter:m1",
    createdAt: t0 + 2_000,
    finishedAt: t0 + 3_000,
    parentRunId: "run:1",
    taskKind: "code_review",
    tier: "heavy",
    readOnly: true,
    selectionMode: "auto_exploit",
    providerId: "rt:codex",
    engineKey: codexEngineKey,
    model: "gpt-5.3-codex",
    reasoningEffort: "high",
    status: "failed",
    error: "429 too many requests",
    durationMs: 1_000,
    stepCount: 0,
    outputChars: 0,
    prompt: "Review auth.ts",
  });
  const codexArm = buildSubagentArmKey(codexEngineKey, "gpt-5.3-codex", "high");
  assert.equal(store.subagentRouting.getExact("code_review", "heavy", true, codexArm), undefined);

  // 2. Codex suffers 4 bad runs (2 rework escalations + 2 degenerate outputs) while Claude succeeds cleanly 4 times.
  for (let i = 0; i < 2; i += 1) {
    const ts = t0 + 10_000 + i * 20_000;
    tracker.onSubagentFinished({
      scopeKey: "matter:m1",
      createdAt: ts,
      finishedAt: ts + 5_000,
      parentRunId: `run:bad-${i}`,
      taskKind: "code_review",
      tier: "heavy",
      readOnly: true,
      selectionMode: "auto_exploit",
      providerId: "rt:codex",
      engineKey: codexEngineKey,
      model: "gpt-5.3-codex",
      reasoningEffort: "high",
      status: "completed",
      durationMs: 5_000,
      stepCount: 2,
      outputChars: 500,
      prompt: "Review packages/agent/auth.ts for token leaks",
      paths: ["packages/agent/auth.ts"],
    });
    // Immediate explicit switch to Claude on the same path -> triggers rework_escalated on Codex!
    const attr = tracker.onSubagentDispatched({
      scopeKey: "matter:m1",
      parentRunId: `run:bad-${i}`,
      taskKind: "code_review",
      tier: "heavy",
      engineKey: claudeEngineKey,
      explicitEngineOverride: true,
      prompt: "Review packages/agent/auth.ts for token leaks",
      paths: ["packages/agent/auth.ts"],
      nowMs: ts + 8_000,
    });
    assert.equal(attr.signal, "rework_escalated");

    // Degenerate empty output run on Codex
    tracker.onSubagentFinished({
      scopeKey: "matter:m1",
      createdAt: ts + 10_000,
      finishedAt: ts + 11_000,
      parentRunId: `run:deg-${i}`,
      taskKind: "code_review",
      tier: "heavy",
      readOnly: true,
      selectionMode: "auto_exploit",
      providerId: "rt:codex",
      engineKey: codexEngineKey,
      model: "gpt-5.3-codex",
      reasoningEffort: "high",
      status: "completed",
      durationMs: 1_000,
      stepCount: 0,
      outputChars: 12,
      prompt: "Review packages/agent/store.ts",
    });
  }

  for (let i = 0; i < 4; i += 1) {
    const ts = t0 + 100_000 + i * 10_000;
    tracker.onSubagentFinished({
      scopeKey: "matter:m2",
      createdAt: ts,
      finishedAt: ts + 8_000,
      parentRunId: `run:good-${i}`,
      taskKind: "code_review",
      tier: "heavy",
      readOnly: true,
      selectionMode: "auto_exploit",
      providerId: "rt:claude",
      engineKey: claudeEngineKey,
      model: "claude-opus-4-6",
      status: "completed",
      durationMs: 8_000,
      stepCount: 4,
      outputChars: 1_400,
      prompt: `Review module ${i}`,
    });
    tracker.onParentRunCompleted(`run:good-${i}`, ts + 9_000);
  }

  // Verify raw prompt text was NOT persisted in subagent_routing_runs.
  const storedFingerprints = store.db.prepare("SELECT prompt_fingerprint FROM subagent_routing_runs").all();
  for (const row of storedFingerprints) {
    assert.ok(!String(row.prompt_fingerprint ?? "").includes("token leaks"));
  }

  // Now ask the unified router to auto-select for `code_review` (even when caller is Claude, so Codex gets diversity bonus):
  // Claude must still win because Codex's learned quality fell below the floor!
  const learnedRoute = await resolveSubagentRoute({
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    callerProvider: CLAUDE_PROVIDER,
    requestedTaskKind: "code_review",
    requestedTier: "heavy",
    readOnly: true,
    statsLookup: store.subagentRouting,
    getProviderHealth: () => ({ status: "ok" }),
    getInFlightCount: () => 0,
    getSlotDefaults: () => ({}),
    getModelCatalog: async (id) => CATALOGS[id] ?? null,
    nowMs: t0 + 200_000,
  });
  assert.equal(learnedRoute.targetProvider.id, "rt:claude");
  assert.equal(learnedRoute.model, "claude-opus-4-6");
  assert.equal(learnedRoute.routing.mode, "auto_exploit");
});

test("v44 -> v45 migration creates subagent routing learning tables cleanly", (t) => {
  const { dir, store, trackStore } = createTempStore(t);
  store.db.exec(`
    DROP TABLE IF EXISTS subagent_routing_runs;
    DROP TABLE IF EXISTS subagent_arm_stats;
    DELETE FROM schema_migrations WHERE version > 44;
    UPDATE schema_meta SET value = '44' WHERE key = 'schema_version';
    PRAGMA user_version = 44;
  `);
  store.close();

  const upgraded = trackStore(new AgentStore(dir));
  assert.ok(upgraded.migrationReport.appliedVersions.includes(45));
  assert.ok(upgraded.migrationReport.appliedVersions.includes(47));
  assert.equal(upgraded.migrationReport.toVersion, LATEST_LOCAL_SCHEMA_VERSION);
  const routingStore = new SubagentRoutingStore(upgraded.db);
  const id = routingStore.recordRun({
    createdAt: 1_750_000_000_000,
    finishedAt: 1_750_000_005_000,
    taskKind: "general",
    tier: "balanced",
    readOnly: true,
    selectionMode: "auto_exploit",
    providerId: "rt:codex",
    armKey: "codex::gpt-5.3-codex::medium",
    status: "completed",
    durationMs: 5_000,
    stepCount: 3,
    outputChars: 420,
  });
  assert.ok(id.startsWith("srr_"));
  assert.equal(routingStore.listArmStats().length, 1);
  routingStore.resetLearningStats();
  assert.equal(routingStore.listArmStats().length, 0);
});

test("v46 -> v47 migration adds plan_step_id columns/index and supports deterministic plan-step rework attribution", (t) => {
  const { dir, store, trackStore } = createTempStore(t);
  // Simulate a v46 DB where subagent_routing_runs exists without v47 columns
  store.db.exec(`
    DROP INDEX IF EXISTS subagent_routing_runs_plan_step_idx;
    ALTER TABLE subagent_routing_runs RENAME TO subagent_routing_runs_old;
    CREATE TABLE subagent_routing_runs (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      parent_run_id TEXT,
      channel_id TEXT,
      root_task_id TEXT,
      task_kind TEXT NOT NULL,
      tier TEXT NOT NULL,
      read_only INTEGER NOT NULL,
      selection_mode TEXT NOT NULL,
      caller_engine_key TEXT,
      provider_id TEXT NOT NULL,
      arm_key TEXT NOT NULL,
      status TEXT NOT NULL,
      error_kind TEXT,
      duration_ms INTEGER NOT NULL,
      step_count INTEGER NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER,
      output_chars INTEGER NOT NULL,
      rework_signal TEXT,
      rework_attributed_at INTEGER,
      prompt_fingerprint TEXT
    ) STRICT;
    DROP TABLE subagent_routing_runs_old;
    DELETE FROM schema_migrations WHERE version > 46;
    UPDATE schema_meta SET value = '46' WHERE key = 'schema_version';
    PRAGMA user_version = 46;
  `);
  store.close();

  const upgraded = trackStore(new AgentStore(dir));
  assert.deepEqual(upgraded.migrationReport.appliedVersions,
    Array.from({ length: LATEST_LOCAL_SCHEMA_VERSION - 46 }, (_, i) => 47 + i));
  assert.equal(upgraded.migrationReport.toVersion, LATEST_LOCAL_SCHEMA_VERSION);

  const cols = new Set(
    upgraded.db.prepare("PRAGMA table_info(subagent_routing_runs)").all().map((c) => c.name),
  );
  assert.ok(cols.has("plan_step_id"));
  assert.ok(cols.has("plan_suggested_tier"));
  assert.ok(cols.has("tier_override_direction"));

  assert.equal(computeTierOverrideDirection(undefined, "heavy"), undefined);
  assert.equal(computeTierOverrideDirection("light", "heavy"), "upgraded");
  assert.equal(computeTierOverrideDirection("heavy", "light"), "downgraded");
  assert.equal(computeTierOverrideDirection("balanced", "balanced"), "none");

  const routingStore = new SubagentRoutingStore(upgraded.db);
  const tracker = new SubagentTelemetryTracker(routingStore);
  const t0 = 1_760_000_000_000;

  // Run 1: light search_extract on step_abc12345
  const run1Id = tracker.onSubagentFinished({
    scopeKey: "matter:m1",
    createdAt: t0,
    finishedAt: t0 + 3_000,
    parentRunId: "run_parent_1",
    rootTaskId: "m1",
    planStepId: "step_abc12345",
    planSuggestedTier: "light",
    tierOverrideDirection: "none",
    taskKind: "search_extract",
    tier: "light",
    readOnly: true,
    selectionMode: "auto_exploit",
    providerId: "rt:codex",
    engineKey: "codex",
    armKey: "codex::gpt-5-mini::low",
    status: "completed",
    durationMs: 3_000,
    stepCount: 2,
    outputChars: 300,
    prompt: "梳理现有侧栏开关与宽度监听实现",
  });

  // Run 2: completely different wording & escalated to heavy debug_root_cause on the SAME planStepId
  const attr = tracker.onSubagentDispatched({
    scopeKey: "matter:m1",
    parentRunId: "run_parent_1",
    planStepId: "step_abc12345",
    taskKind: "debug_root_cause",
    tier: "heavy",
    engineKey: "claude-code",
    explicitEngineOverride: false,
    prompt: "Trace why ResizeObserver state desynchronizes across split panes",
    nowMs: t0 + 10_000,
  });
  assert.equal(attr.attributedRunId, run1Id);
  assert.equal(attr.signal, "rework_escalated");

  const run1Row = upgraded.db
    .prepare("SELECT plan_step_id, plan_suggested_tier, tier_override_direction, rework_signal FROM subagent_routing_runs WHERE id = ?")
    .get(run1Id);
  assert.equal(run1Row.plan_step_id, "step_abc12345");
  assert.equal(run1Row.plan_suggested_tier, "light");
  assert.equal(run1Row.tier_override_direction, "none");
  assert.equal(run1Row.rework_signal, "rework_escalated");

  // Counter-case 1: two independent non-escalated calls in the same step (disjoint prompt & paths) must NOT be marked rework_retry
  const indepRunId = tracker.onSubagentFinished({
    scopeKey: "matter:m2",
    createdAt: t0,
    finishedAt: t0 + 2_000,
    parentRunId: "run_parent_2",
    rootTaskId: "m2",
    planStepId: "step_indep",
    planStepKey: "chain1:step_indep",
    taskKind: "search_extract",
    tier: "light",
    readOnly: true,
    selectionMode: "auto_exploit",
    providerId: "rt:codex",
    engineKey: "codex",
    armKey: "codex::gpt-5-mini::low",
    status: "completed",
    durationMs: 2_000,
    stepCount: 1,
    outputChars: 200,
    prompt: "Inspect authentication middleware token expiry",
    paths: ["src/auth/middleware.ts"],
  });
  const indepAttr = tracker.onSubagentDispatched({
    scopeKey: "matter:m2",
    parentRunId: "run_parent_2",
    planStepId: "step_indep",
    planStepKey: "chain1:step_indep",
    taskKind: "search_extract",
    tier: "light",
    engineKey: "codex",
    explicitEngineOverride: false,
    prompt: "Summarize billing invoice PDF layout templates",
    paths: ["src/billing/invoice.ts"],
    nowMs: t0 + 5_000,
  });
  assert.equal(indepAttr.attributedRunId, undefined);
  assert.equal(indepAttr.signal, undefined);
  assert.equal(
    upgraded.db.prepare("SELECT rework_signal FROM subagent_routing_runs WHERE id = ?").get(indepRunId).rework_signal,
    null,
  );

  // Counter-case 2: similar task on step B must NOT steal attribution when retrying step A, and cross-step similarity must NOT attribute
  const stepARunId = tracker.onSubagentFinished({
    scopeKey: "matter:m3",
    createdAt: t0,
    finishedAt: t0 + 2_000,
    parentRunId: "run_parent_3",
    rootTaskId: "m3",
    planStepId: "step_A",
    planStepKey: "chain1:step_A",
    taskKind: "search_extract",
    tier: "light",
    readOnly: true,
    selectionMode: "auto_exploit",
    providerId: "rt:codex",
    engineKey: "codex",
    armKey: "codex::gpt-5-mini::low",
    status: "completed",
    durationMs: 2_000,
    stepCount: 2,
    outputChars: 240,
    prompt: "Inspect sidebar layout toggle state in workspace panel",
    paths: ["src/layout/sidebar.tsx"],
  });
  const stepBRunId = tracker.onSubagentFinished({
    scopeKey: "matter:m3",
    createdAt: t0 + 3_000,
    finishedAt: t0 + 5_000,
    parentRunId: "run_parent_3",
    rootTaskId: "m3",
    planStepId: "step_B",
    planStepKey: "chain1:step_B",
    taskKind: "search_extract",
    tier: "light",
    readOnly: true,
    selectionMode: "auto_exploit",
    providerId: "rt:codex",
    engineKey: "codex",
    armKey: "codex::gpt-5-mini::low",
    status: "completed",
    durationMs: 2_000,
    stepCount: 2,
    outputChars: 240,
    prompt: "Inspect sidebar layout toggle state in workspace panel",
    paths: ["src/layout/sidebar.tsx"],
  });
  const retryA = tracker.onSubagentDispatched({
    scopeKey: "matter:m3",
    parentRunId: "run_parent_3",
    planStepId: "step_A",
    planStepKey: "chain1:step_A",
    taskKind: "search_extract",
    tier: "light",
    engineKey: "codex",
    explicitEngineOverride: false,
    prompt: "Inspect sidebar layout toggle state in workspace panel again",
    paths: ["src/layout/sidebar.tsx"],
    nowMs: t0 + 8_000,
  });
  assert.equal(retryA.attributedRunId, stepARunId);
  assert.equal(retryA.signal, "rework_retry");
  assert.equal(
    upgraded.db.prepare("SELECT rework_signal FROM subagent_routing_runs WHERE id = ?").get(stepBRunId).rework_signal,
    null,
  );

  // Counter-case 3: different turn chain (different planStepKey) with identical step title ID must NOT cross-attribute
  const chain2Attr = tracker.onSubagentDispatched({
    scopeKey: "matter:m3",
    parentRunId: "run_parent_4",
    planStepId: "step_B",
    planStepKey: "chain2:step_B",
    taskKind: "search_extract",
    tier: "heavy",
    engineKey: "codex",
    explicitEngineOverride: false,
    prompt: "Inspect sidebar layout toggle state in workspace panel",
    paths: ["src/layout/sidebar.tsx"],
    nowMs: t0 + 9_000,
  });
  assert.equal(chain2Attr.attributedRunId, undefined);
});
