import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { RUNTIME_CATALOG_BY_PRESET, RUNTIME_ENGINE_CATALOG, getRuntimeMultiSlotSpec } from "./runtime-catalog.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import {
  DEFAULT_RUNTIME_PRESET_POOL_POLICY,
  RuntimePoolScheduler,
  ensureIsolatedSlotDir,
  isOAuthIsolatedSlot,
  isOAuthSubscriptionSlot,
  isSameVendorOAuthFallbackBlocked,
  isSlotEligibleForAutoPool,
  matchFailoverRule,
  mergePreservedProviderConfig,
  mergeRuntimePoolPolicyPatch,
  normalizeEngineFailoverPolicy,
  normalizeRuntimePoolSettings,
  removeIsolatedSlotDirIfManaged,
  resolveRuntimeAttempt,
} from "./runtime-pool.ts";
import { RuntimeQuotaService } from "./runtime-quota.ts";

function makeProvider(id, preset, overrides = {}) {
  return {
    id,
    name: overrides.name ?? id,
    kind: overrides.kind ?? "cli_process",
    preset,
    command: overrides.command ?? "/bin/echo",
    config: overrides.config ?? {},
    available: overrides.available ?? true,
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
  };
}

describe("runtime multi-slot catalog specs & directory isolation", () => {
  it("scopes overrides to the selected backup engine and keeps them out of partner and slot defaults", () => {
    const main = makeProvider("rt:agy", "agy");
    const partner = { runtimeProviderId: main.id, runtimeOverride: { model: "main-model", pinProviderSlot: true } };
    const codex = makeProvider("rt:codex:slot", "codex", { config: { model: "slot-default" } });
    const cloud = makeProvider("rt:keyline", "keyline");
    const settings = normalizeRuntimePoolSettings({
      failoverByEngine: {
        "preset:agy": {
          backupEngineKeys: ["preset:keyline", "preset:codex", "preset:claude", "id:rt:local"],
          backupModels: {
            "preset:agy": "wrong-primary", "preset:dsh": "removed",
            "preset:keyline": "cloud-model", "preset:codex": "  chosen  ",
            "preset:claude": "  ", "id:rt:local": "invalid\nname",
          },
        },
      },
    });
    assert.deepEqual(settings.failoverByEngine["preset:agy"].backupModels,
      { "preset:keyline": "cloud-model", "preset:codex": "chosen" });
    const attempt = (provider) => resolveRuntimeAttempt(partner, provider, main, settings);
    assert.deepEqual(attempt(codex).agent.runtimeOverride, { model: "chosen" });
    assert.deepEqual(attempt(cloud).agent.runtimeOverride, { model: "cloud-model" });
    assert.equal(attempt(codex).model, "chosen");
    assert.equal(attempt(main).agent, partner);
    assert.equal(attempt(main).model, "main-model");
    assert.equal(codex.config.model, "slot-default");
    const otherPartner = { runtimeProviderId: cloud.id, runtimeOverride: { model: "other" } };
    const other = resolveRuntimeAttempt(otherPartner, codex, cloud, settings);
    assert.equal(other.model, "slot-default");
    assert.equal(other.agent.runtimeOverride, undefined);
  });

  it("normalizes and resolves model-scoped failover rules including same-engine and multi-model backup targets", () => {
    const agy = makeProvider("rt:agy", "agy", { name: "Antigravity" });
    const codex = makeProvider("rt:codex", "codex", { name: "Codex" });
    const codexIsolated = makeProvider("rt:codex:work", "codex", {
      name: "Codex · Work",
      config: { authMode: "oauth_isolated", slotLabel: "Work", poolRole: "active" },
    });

    const settings = normalizeRuntimePoolSettings({
      failoverByEngine: {
        "preset:agy": {
          rules: [
            {
              id: "claude-group",
              sourceModels: ["claude-opus-4-6", "claude-sonnet-4-6", "CLAUDE-OPUS-4-6"],
              backups: [
                { engineKey: "preset:agy" }, // invalid: same-engine without model
                { engineKey: "preset:agy", model: "claude-opus-4-6" }, // invalid: same as source
                { engineKey: "preset:agy", model: "gemini-2.5-pro" },
                { engineKey: "preset:codex", model: "gpt-5.4" },
                { engineKey: "preset:codex", model: "gpt-5.4-mini" },
                { engineKey: "preset:codex", model: "GPT-5.4" }, // duplicate
              ],
              reservePercent: 20,
              preferredBackup: { engineKey: "preset:agy", model: "gemini-2.5-pro" },
            },
            {
              id: "duplicate-sources-dropped",
              sourceModels: ["claude-opus-4-6"], // already claimed by rule 1 -> dropped, NOT catch-all
              backups: [{ engineKey: "preset:codex", model: "o3" }],
              reservePercent: 0,
            },
            {
              id: "gemini-group",
              sourceModels: ["gemini-2.5-pro"],
              backups: [{ engineKey: "preset:agy", model: "gemini-2.5-flash" }],
              reservePercent: 15,
            },
          ],
        },
        "preset:codex": {
          rules: [
            {
              id: "same-engine-only",
              sourceModels: [],
              backups: [{ engineKey: "preset:codex", model: "gpt-5.4-mini" }],
              reservePercent: 10,
            },
          ],
        },
      },
    });

    const agyPolicy = settings.failoverByEngine["preset:agy"];
    assert.equal(agyPolicy.rules.length, 2);
    assert.deepEqual(agyPolicy.rules[0].sourceModels, ["claude-opus-4-6", "claude-sonnet-4-6"]);
    assert.deepEqual(agyPolicy.rules[0].backups, [
      { engineKey: "preset:agy", model: "gemini-2.5-pro" },
      { engineKey: "preset:codex", model: "gpt-5.4" },
      { engineKey: "preset:codex", model: "gpt-5.4-mini" },
    ]);
    assert.deepEqual(agyPolicy.rules[0].preferredBackup, { engineKey: "preset:agy", model: "gemini-2.5-pro" });
    assert.deepEqual(agyPolicy.rules[1].sourceModels, ["gemini-2.5-pro"]);
    assert.deepEqual(agyPolicy.rules[1].backups, [{ engineKey: "preset:agy", model: "gemini-2.5-flash" }]);

    // Same-engine-only failover policy must be preserved even when cross-engine backupEngineKeys is empty
    const codexPolicy = settings.failoverByEngine["preset:codex"];
    assert.ok(codexPolicy, "same-engine-only failover policy must be kept");
    assert.deepEqual(codexPolicy.backupEngineKeys, []);
    assert.equal(codexPolicy.rules.length, 1);

    assert.equal(matchFailoverRule(agyPolicy, "claude-opus-4-6", "preset:agy")?.id, "claude-group");
    assert.equal(matchFailoverRule(agyPolicy, "GEMINI-2.5-PRO", "preset:agy")?.id, "gemini-group");
    assert.equal(matchFailoverRule(agyPolicy, "unmatched-model", "preset:agy"), undefined);

    // Same-engine backup preserves non-model partner overrides while switching model; cross-engine isolates overrides
    const partner = {
      runtimeProviderId: agy.id,
      runtimeOverride: { model: "claude-opus-4-6", pinProviderSlot: true, extraArgs: ["--fast"] },
    };
    const sameEngineAttempt = resolveRuntimeAttempt(
      partner,
      { provider: agy, model: "gemini-2.5-pro", isBackup: true },
      agy,
      settings,
    );
    assert.deepEqual(sameEngineAttempt.agent.runtimeOverride, {
      model: "gemini-2.5-pro",
      pinProviderSlot: true,
      extraArgs: ["--fast"],
    });
    assert.equal(sameEngineAttempt.model, "gemini-2.5-pro");
    const crossEngineAttempt = resolveRuntimeAttempt(
      partner,
      { provider: codex, model: "gpt-5.4-mini", isBackup: true },
      agy,
      settings,
    );
    assert.deepEqual(crossEngineAttempt.agent.runtimeOverride, { model: "gpt-5.4-mini" });

    // OAuth-isolated slot stays strictly on itself when failing over to another model on the same engine
    const scheduler = new RuntimePoolScheduler();
    const isolatedRes = scheduler.resolveEngineProviderChain({
      primaryProviderId: codexIsolated.id,
      primaryModel: "gpt-5.4",
      allProviders: [codex, codexIsolated],
      poolSettings: settings,
      getHealth: () => ({ providerId: codexIsolated.id, status: "ok" }),
      advanceCursor: false,
    });
    assert.deepEqual(
      isolatedRes.targets.map((t) => [t.provider.id, t.model, Boolean(t.isBackup)]),
      [
        [codexIsolated.id, "gpt-5.4", false],
        [codexIsolated.id, "gpt-5.4-mini", true],
      ],
    );

    // Catch-all rule skips self-identical (sameEngine, sameModel) cleanly, even in manual mode
    const catchAllManual = normalizeRuntimePoolSettings({
      failoverByEngine: {
        "preset:codex": {
          rules: [{
            id: "all",
            sourceModels: [],
            backups: [{ engineKey: "preset:codex", model: "gpt-5.4-mini" }, { engineKey: "preset:agy", model: "gemini-2.5-pro" }],
            reservePercent: 0,
            preferredBackup: { engineKey: "preset:codex", model: "gpt-5.4-mini" },
          }],
        },
      },
    });
    const alreadyOnPreferred = scheduler.resolveEngineProviderChain({
      primaryProviderId: codex.id,
      primaryModel: "gpt-5.4-mini",
      allProviders: [codex, agy],
      poolSettings: catchAllManual,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
      advanceCursor: false,
    });
    assert.deepEqual(
      alreadyOnPreferred.targets.map((t) => [t.provider.id, t.model]),
      [[codex.id, "gpt-5.4-mini"], [agy.id, "gemini-2.5-pro"]],
    );
    assert.equal(alreadyOnPreferred.preflightSwitch, undefined);
    assert.equal(normalizeEngineFailoverPolicy({ rules: [] }, "preset:agy").rules, undefined);
  });

  it("declares official OAuth isolation, API Key presets, and explicit unsupported engines accurately", () => {
    // Official isolated OAuth directory support (strict compliance: bind-only isolation; Gemini excluded to avoid Google OAuth ban risk)
    for (const [preset, expectedEnv] of [
      ["codex", "CODEX_HOME"],
      ["claude", "CLAUDE_CONFIG_DIR"],
      ["opencode", "OPENCODE_CONFIG_DIR"],
      ["kimi", "KIMI_CODE_HOME"],
      ["hermes", "HERMES_HOME"],
      ["cline", "CLINE_DIR"],
      ["goose", "GOOSE_CONFIG_DIR"],
    ]) {
      const spec = getRuntimeMultiSlotSpec(preset);
      assert.equal(spec.supported, true, `${preset} should support multi-slot`);
      assert.equal(spec.oauthIsolation?.envVar, expectedEnv, `${preset} should use ${expectedEnv}`);
    }

    for (const removed of ["gemini", "cursor", "iflow"]) {
      assert.equal(getRuntimeMultiSlotSpec(removed).supported, false);
    }

    // Codex seeds file-based credential store to avoid macOS Keychain collision across CODEX_HOME dirs
    const codexSpec = getRuntimeMultiSlotSpec("codex");
    assert.ok(
      codexSpec.oauthIsolation?.seedFiles?.some((f) => f.relativePath === "config.toml" && f.content.includes('cli_auth_credentials_store = "file"')),
    );

    // OpenCode isolates both OPENCODE_CONFIG_DIR and XDG_DATA_HOME
    const opencodeSpec = getRuntimeMultiSlotSpec("opencode");
    assert.ok(opencodeSpec.oauthIsolation?.extraEnvVars?.some((e) => e.envVar === "XDG_DATA_HOME"));

    // API-key-only multi-slot engines (no OAuth directory isolation)
    for (const preset of ["copilot", "qwen", "droid", "amp"]) {
      const spec = getRuntimeMultiSlotSpec(preset);
      assert.equal(spec.supported, true, `${preset} should support multi-slot via API key/env`);
      assert.equal(spec.oauthIsolation, undefined, `${preset} should not claim fake OAuth isolation`);
      assert.ok((spec.apiKeyPresets?.length ?? 0) > 0, `${preset} should provide API key preset(s)`);
    }

    // Desktop-coupled / global-singleton engines explicitly marked unsupported
    for (const preset of ["agy", "grok", "dsh", "trae", "doubao", "codebuddy"]) {
      const spec = getRuntimeMultiSlotSpec(preset);
      assert.equal(spec.supported, false, `${preset} should be marked unsupported for multi-slot`);
      assert.ok(spec.unsupportedReason, `${preset} should explain why multi-slot is unsupported`);
    }
  });

  it("initializes isolated profile directories safely and refuses to delete paths outside runtime-profiles", () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-slot-iso-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "keyline-outside-"));
    try {
      const codexIso = RUNTIME_CATALOG_BY_PRESET.get("codex").multiSlotSpec.oauthIsolation;
      const ensured = ensureIsolatedSlotDir({
        dataDir: dir,
        slotId: "rt:codex:work1",
        oauthSpec: codexIso,
      });
      assert.ok(existsSync(ensured.isolatedDir));
      assert.equal(ensured.env.CODEX_HOME, ensured.isolatedDir);
      const seededToml = readFileSync(join(ensured.isolatedDir, "config.toml"), "utf8");
      assert.match(seededToml, /cli_auth_credentials_store = "file"/);

      // Should not overwrite user edits on subsequent ensure calls
      writeFileSync(join(ensured.isolatedDir, "config.toml"), 'model = "gpt-5.4"\n');
      ensureIsolatedSlotDir({
        dataDir: dir,
        slotId: "rt:codex:work1",
        oauthSpec: codexIso,
        existingDir: ensured.isolatedDir,
      });
      assert.equal(readFileSync(join(ensured.isolatedDir, "config.toml"), "utf8"), 'model = "gpt-5.4"\n');

      // Refuses deleting unmanaged directories
      assert.equal(removeIsolatedSlotDirIfManaged(dir, outsideDir), false);
      assert.ok(existsSync(outsideDir));

      // Removes managed directory cleanly
      assert.equal(removeIsolatedSlotDirIfManaged(dir, ensured.isolatedDir), true);
      assert.equal(existsSync(ensured.isolatedDir), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("preserves user slot config during runtime rediscovery", () => {
    const merged = mergePreservedProviderConfig(
      { argsTemplate: ["exec"], outputMode: "jsonl" },
      {
        argsTemplate: ["old"],
        slotLabel: "主力账号",
        poolRole: "fallback_only",
        poolOrder: 20,
        env: { OPENAI_API_KEY: "sk-test" },
        model: "gpt-5.4",
      },
    );
    assert.deepEqual(merged.argsTemplate, ["exec"]);
    assert.equal(merged.slotLabel, "主力账号");
    assert.equal(merged.poolRole, "fallback_only");
    assert.equal(merged.poolOrder, 20);
    assert.deepEqual(merged.env, { OPENAI_API_KEY: "sk-test" });
    assert.equal(merged.model, "gpt-5.4");
  });
});

describe("RuntimePoolScheduler rotation & failover strategies", () => {
  const slot1 = makeProvider("rt:codex", "codex", { name: "Codex CLI", config: { poolOrder: 0 }, createdAt: 1 });
  const slot2 = makeProvider("rt:codex:work", "codex", { name: "Codex · 公司", config: { slotLabel: "公司", poolOrder: 10 }, createdAt: 2 });
  const slot3 = makeProvider("rt:codex:api", "codex", { name: "Codex · API 备用", config: { slotLabel: "API 备用", poolRole: "fallback_only", poolOrder: 20 }, createdAt: 3 });
  const slotDisabled = makeProvider("rt:codex:off", "codex", { name: "Codex · 停用", config: { slotLabel: "停用", poolRole: "disabled", poolOrder: 30 }, createdAt: 4 });
  const claude = makeProvider("rt:claude", "claude", { name: "Claude Code CLI", createdAt: 5 });

  it("smart_balance rotates equal slots, avoids busy slots, prefers higher remaining quota, and keeps fallback_only as backup", () => {
    const scheduler = new RuntimePoolScheduler();
    const providers = [slot1, slot2, slot3, slotDisabled, claude];
    const poolSettings = normalizeRuntimePoolSettings({ byPreset: { codex: { ...DEFAULT_RUNTIME_PRESET_POOL_POLICY, strategy: "smart_balance" } } });

    // No live quota yet -> rotates smoothly between active slots (never picks fallback_only or disabled)
    const r1 = scheduler.resolvePooledProviderChain({
      primaryProviderId: slot1.id,
      fallbackProviderIds: [claude.id],
      allProviders: providers,
      poolSettings,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
    });
    const r2 = scheduler.resolvePooledProviderChain({
      primaryProviderId: slot1.id,
      fallbackProviderIds: [claude.id],
      allProviders: providers,
      poolSettings,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
    });
    assert.equal(r1.chain[0].id, slot1.id);
    assert.equal(r2.chain[0].id, slot2.id);
    assert.ok(!r1.chain.some((p) => p.id === slotDisabled.id), "disabled slot must be excluded");
    assert.equal(r1.chain[2].id, slot3.id, "fallback_only slot comes after active slots");
    assert.equal(r1.chain[3].id, claude.id, "cross-engine fallback comes after same-engine fallback_only");

    // In-flight avoidance: mark slot1 busy -> picks slot2 even if cursor points to slot1
    scheduler.acquire(slot1.id);
    const busyPick = scheduler.resolvePooledProviderChain({
      primaryProviderId: slot1.id,
      allProviders: providers,
      poolSettings,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
    });
    assert.equal(busyPick.chain[0].id, slot2.id);
    scheduler.release(slot1.id);

    // Live remaining quota preference: slot2 has 80% remaining (20% used), slot1 has 30% remaining (70% used)
    const quotaPick = scheduler.resolvePooledProviderChain({
      primaryProviderId: slot1.id,
      allProviders: providers,
      poolSettings,
      getHealth: (p) => ({
        providerId: p.id,
        status: "ok",
        maxUsedPercent: p.id === slot1.id ? 70 : p.id === slot2.id ? 20 : 0,
      }),
    });
    assert.equal(quotaPick.chain[0].id, slot2.id);

    // When all active slots are rate-limited, promotes fallback_only slot before cross-engine fallback
    const allActiveLimited = scheduler.resolvePooledProviderChain({
      primaryProviderId: slot1.id,
      fallbackProviderIds: [claude.id],
      allProviders: providers,
      poolSettings,
      getHealth: (p) => ({
        providerId: p.id,
        status: p.id === slot1.id || p.id === slot2.id ? "rate_limited" : "ok",
      }),
    });
    assert.equal(allActiveLimited.chain[0].id, slot3.id);
    assert.equal(allActiveLimited.preflightSwitch?.toProvider.id, slot3.id);
  });

  it("preserves active session stickiness until sticky slot becomes rate-limited", () => {
    const scheduler = new RuntimePoolScheduler();
    const providers = [slot1, slot2, slot3];
    const poolSettings = mergeRuntimePoolPolicyPatch({ byPreset: {} }, "codex", {
      strategy: "round_robin",
      stickySession: true,
    });

    const turn1 = scheduler.resolvePooledProviderChain({
      primaryProviderId: slot1.id,
      stickyProviderId: slot2.id,
      allProviders: providers,
      poolSettings,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
    });
    assert.equal(turn1.chain[0].id, slot2.id);
    assert.equal(turn1.poolSelection?.reason, "sticky_session");

    // Once sticky slot2 hits rate limit, automatically switches to healthy slot1 with preflightSwitch
    const turn2 = scheduler.resolvePooledProviderChain({
      primaryProviderId: slot1.id,
      stickyProviderId: slot2.id,
      allProviders: providers,
      poolSettings,
      getHealth: (p) => ({
        providerId: p.id,
        status: p.id === slot2.id ? "rate_limited" : "ok",
        detail: p.id === slot2.id ? "429 limit" : undefined,
      }),
    });
    assert.equal(turn2.chain[0].id, slot1.id);
    assert.equal(turn2.preflightSwitch?.fromProvider.id, slot2.id);
    assert.equal(turn2.preflightSwitch?.toProvider.id, slot1.id);
  });

  it("supports fill_then_next low-quota threshold, strict round_robin, and pinProviderSlot isolation", () => {
    const scheduler = new RuntimePoolScheduler();
    const providers = [slot1, slot2, slot3];

    // fill_then_next sticks to slot1 while remaining > 5%, moves to slot2 when slot1 remaining <= 5%
    const fillPolicy = mergeRuntimePoolPolicyPatch({ byPreset: {} }, "codex", {
      strategy: "fill_then_next",
      lowQuotaThresholdPct: 5,
    });
    const fillNormal = scheduler.resolvePooledProviderChain({
      primaryProviderId: slot1.id,
      allProviders: providers,
      poolSettings: fillPolicy,
      getHealth: (p) => ({ providerId: p.id, status: "ok", maxUsedPercent: p.id === slot1.id ? 80 : 10 }),
    });
    assert.equal(fillNormal.chain[0].id, slot1.id);

    const fillNearEmpty = scheduler.resolvePooledProviderChain({
      primaryProviderId: slot1.id,
      allProviders: providers,
      poolSettings: fillPolicy,
      getHealth: (p) => ({ providerId: p.id, status: "warning", maxUsedPercent: p.id === slot1.id ? 96 : 10 }),
    });
    assert.equal(fillNearEmpty.chain[0].id, slot2.id);

    // round_robin cycles cleanly
    const rrPolicy = mergeRuntimePoolPolicyPatch({ byPreset: {} }, "codex", {
      strategy: "round_robin",
      stickySession: false,
    });
    const seq = [0, 1, 2].map(() => scheduler.resolvePooledProviderChain({
      primaryProviderId: slot1.id,
      allProviders: providers,
      poolSettings: rrPolicy,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
    }).chain[0].id);
    assert.deepEqual(seq, [slot1.id, slot2.id, slot1.id]);

    // pinProviderSlot locks strictly to slot2 without rotating to slot1
    const pinned = scheduler.resolvePooledProviderChain({
      primaryProviderId: slot2.id,
      pinProviderSlot: true,
      allProviders: providers,
      poolSettings: rrPolicy,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
    });
    assert.deepEqual(pinned.chain.map((p) => p.id), [slot2.id]);

    // Unrelated custom / generic acp providers must NEVER be auto-pooled together by shared generic preset
    const customA = makeProvider("rt:custom-a", "custom", { name: "Custom A" });
    const customB = makeProvider("rt:custom-b", "custom", { name: "Custom B" });
    const customRes1 = scheduler.resolvePooledProviderChain({
      primaryProviderId: customA.id,
      fallbackProviderIds: [customB.id],
      allProviders: [customA, customB],
      poolSettings: rrPolicy,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
    });
    const customRes2 = scheduler.resolvePooledProviderChain({
      primaryProviderId: customA.id,
      fallbackProviderIds: [customB.id],
      allProviders: [customA, customB],
      poolSettings: rrPolicy,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
    });
    assert.deepEqual(customRes1.chain.map((p) => p.id), [customA.id, customB.id]);
    assert.deepEqual(customRes2.chain.map((p) => p.id), [customA.id, customB.id]);
  });

  it("strict compliance: excludes oauth_isolated slots from auto-pooling, failover, cross-engine expansion, and manual same-vendor OAuth chaining", () => {
    const scheduler = new RuntimePoolScheduler();
    const primaryOAuth = makeProvider("rt:codex", "codex", {
      name: "Codex CLI",
      config: { poolOrder: 0 },
      createdAt: 1,
    });
    const isolatedWorkOAuth = makeProvider("rt:codex:work", "codex", {
      name: "Codex · 公司 Team",
      config: { slotLabel: "公司 Team", authMode: "oauth_isolated", poolRole: "active", poolOrder: 10 },
      createdAt: 2,
    });
    const apiKeyBackup = makeProvider("rt:codex:api", "codex", {
      name: "Codex · API 兜底",
      config: {
        slotLabel: "API 兜底",
        authMode: "api_key",
        poolRole: "fallback_only",
        poolOrder: 20,
        env: { OPENAI_API_KEY: "sk-test-123" },
      },
      createdAt: 3,
    });
    const claudePrimary = makeProvider("rt:claude", "claude", { name: "Claude Code CLI", createdAt: 4 });
    const claudeIsolated = makeProvider("rt:claude:work", "claude", {
      name: "Claude · 公司",
      config: { slotLabel: "公司", authMode: "oauth_isolated", poolRole: "active", poolOrder: 10 },
      createdAt: 5,
    });
    const claudeApi = makeProvider("rt:claude:api", "claude", {
      name: "Claude · API",
      config: { slotLabel: "API", authMode: "api_key", poolRole: "fallback_only", poolOrder: 20, env: { ANTHROPIC_API_KEY: "sk-ant-1" } },
      createdAt: 6,
    });

    assert.equal(isOAuthIsolatedSlot(isolatedWorkOAuth), true);
    assert.equal(isSlotEligibleForAutoPool(isolatedWorkOAuth), false);
    assert.equal(isSlotEligibleForAutoPool(primaryOAuth), true);
    assert.equal(isSlotEligibleForAutoPool(apiKeyBackup), true);
    assert.equal(isOAuthSubscriptionSlot(primaryOAuth), true);
    assert.equal(isOAuthSubscriptionSlot(apiKeyBackup), false);
    assert.equal(isSameVendorOAuthFallbackBlocked(primaryOAuth, isolatedWorkOAuth), true);
    assert.equal(isSameVendorOAuthFallbackBlocked(isolatedWorkOAuth, primaryOAuth), true);
    assert.equal(isSameVendorOAuthFallbackBlocked(primaryOAuth, apiKeyBackup), false);
    assert.equal(isSameVendorOAuthFallbackBlocked(primaryOAuth, claudePrimary), false);

    const rrPolicy = mergeRuntimePoolPolicyPatch({ byPreset: {} }, "codex", {
      strategy: "round_robin",
      stickySession: false,
    });

    // 1. Only default OAuth + isolated OAuth -> NEVER rotates or fails over to isolatedWorkOAuth
    const onlyTwoOAuth = [primaryOAuth, isolatedWorkOAuth, claudePrimary];
    const r1 = scheduler.resolvePooledProviderChain({
      primaryProviderId: primaryOAuth.id,
      fallbackProviderIds: [isolatedWorkOAuth.id, claudePrimary.id],
      allProviders: onlyTwoOAuth,
      poolSettings: rrPolicy,
      getHealth: (p) => ({ providerId: p.id, status: p.id === primaryOAuth.id ? "rate_limited" : "ok" }),
    });
    assert.deepEqual(
      r1.chain.map((p) => p.id),
      [claudePrimary.id, primaryOAuth.id],
      "must skip same-vendor oauth_isolated even if manually listed in fallbackProviderIds",
    );
    assert.ok(!r1.chain.some((p) => p.id === isolatedWorkOAuth.id));

    // 2. Default OAuth + isolated OAuth + API Key fallback -> runs default when healthy, fails over to API key on 429, NEVER touches isolatedWorkOAuth
    const mixedProviders = [primaryOAuth, isolatedWorkOAuth, apiKeyBackup, claudePrimary, claudeIsolated, claudeApi];
    const healthyMixed = scheduler.resolvePooledProviderChain({
      primaryProviderId: primaryOAuth.id,
      fallbackProviderIds: [claudePrimary.id],
      allProviders: mixedProviders,
      poolSettings: rrPolicy,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
    });
    assert.equal(healthyMixed.chain[0].id, primaryOAuth.id);
    assert.equal(healthyMixed.chain[1].id, apiKeyBackup.id);
    assert.ok(!healthyMixed.chain.some((p) => p.id === isolatedWorkOAuth.id), "isolated OAuth must never enter pool");
    assert.ok(!healthyMixed.chain.some((p) => p.id === claudeIsolated.id), "cross-engine expansion must exclude isolated OAuth");
    assert.ok(healthyMixed.chain.some((p) => p.id === claudeApi.id), "cross-engine expansion may include compliant API key fallback");

    const limitedMixed = scheduler.resolvePooledProviderChain({
      primaryProviderId: primaryOAuth.id,
      fallbackProviderIds: [claudePrimary.id],
      allProviders: mixedProviders,
      poolSettings: rrPolicy,
      getHealth: (p) => ({ providerId: p.id, status: p.id === primaryOAuth.id ? "rate_limited" : "ok" }),
    });
    assert.equal(limitedMixed.chain[0].id, apiKeyBackup.id, "default OAuth should fail over to compliant API key backup");
    assert.ok(!limitedMixed.chain.some((p) => p.id === isolatedWorkOAuth.id));

    // 3. Partner explicitly bound to isolatedWorkOAuth -> stays locked to itself (+ cross-engine fallback), never leaks into primaryOAuth
    const workPartner = scheduler.resolvePooledProviderChain({
      primaryProviderId: isolatedWorkOAuth.id,
      fallbackProviderIds: [primaryOAuth.id, claudePrimary.id],
      allProviders: mixedProviders,
      poolSettings: rrPolicy,
      getHealth: (p) => ({ providerId: p.id, status: "ok" }),
    });
    assert.deepEqual(workPartner.chain.map((p) => p.id), [isolatedWorkOAuth.id, claudePrimary.id]);
  });
});

describe("AgentEngine multi-slot RPCs & lifecycle integration", () => {
  it("rechecks manual commands without replacing missing paths with PATH or a sibling slot", async (t) => {
    const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cli-path-");
    const store = new AgentStore(dir);
    onCleanup(() => store.close());
    const engine = new AgentEngine(store, async () => ({}), () => {});
    onCleanup(() => engine.close());
    t.mock.method(engine.keylineAI, "auth", async () => ({ status: "unknown" }));

    const windows = process.platform === "win32";
    const file = windows ? "codex.cmd" : "codex";
    const automatic = join(dir, file);
    const missing = join(dir, "missing", file);
    writeFileSync(automatic, windows ? "@echo off\r\necho automatic\r\n" : "#!/bin/sh\necho automatic\n", { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = dir + delimiter + path;
    onCleanup(() => { process.env.PATH = path; });

    // Keep the scan independent of other installed CLIs on this machine.
    for (const entry of RUNTIME_ENGINE_CATALOG) {
      if (entry.preset === "keyline" || entry.preset === "codex") continue;
      store.workspace.upsertProvider({ ...entry, command: missing, config: { manualCommand: true } });
    }
    const primary = makeProvider("rt:codex", "codex", {
      command: process.execPath, config: { manualCommand: true, model: "selected" },
    });
    const custom = makeProvider("rt:custom", "custom", { command: process.execPath });
    for (const preset of ["iflow", "cursor", "gemini"]) {
      const removed = makeProvider("rt:" + preset, preset, { command: process.execPath });
      store.workspace.upsertProvider(removed);
      assert.throws(() => engine.handle("runtime_provider_upsert", removed), /下架/);
    }
    await engine.handle("runtime_provider_upsert", custom);
    await engine.handle("runtime_provider_upsert", primary);
    const [checked] = await engine.handle("runtime_probe", { providerId: primary.id });
    assert.equal(checked.provider.available, true);
    const discover = async () => new Map((await engine.handle("runtime_discover", {})).map(p => [p.id, p]));
    const initial = await discover();
    for (const preset of ["iflow", "cursor", "gemini"]) assert.equal(initial.has("rt:" + preset), false);
    assert.equal(initial.get(primary.id).command, process.execPath);
    assert.equal(initial.get(primary.id).detectedVersion, process.version);
    assert.deepEqual(initial.get(primary.id).config, primary.config);
    assert.equal(initial.get(custom.id).available, true);

    await engine.handle("runtime_provider_upsert", { ...checked.provider, command: missing });
    const unavailable = (await discover()).get(primary.id);
    assert.equal(unavailable.command, missing);
    assert.equal(unavailable.available, false);
    assert.equal(unavailable.detectedVersion, undefined);
    await engine.handle("runtime_provider_upsert", { ...primary, command: dir });
    const [directory] = await engine.handle("runtime_probe", { providerId: primary.id });
    assert.equal(directory.provider.available, false);

    // Clearing the explicit choice restores PATH discovery for the primary only.
    await engine.handle("runtime_provider_upsert", { ...primary, config: {} });
    const slot = await engine.handle("runtime_slot_create", {
      preset: "codex", slotLabel: "Manual", authMode: "custom_env", command: missing,
    });
    const reset = await discover();
    assert.equal(reset.get(primary.id).command, automatic);
    assert.equal(reset.get(primary.id).detectedVersion, "automatic");
    assert.equal(reset.get(slot.id).command, missing);
    assert.equal(reset.get(slot.id).available, false);
    const inherited = await engine.handle("runtime_slot_update", { providerId: slot.id, command: "codex" });
    assert.equal(inherited.config.manualCommand, undefined);
    assert.equal(inherited.command, automatic);
    assert.equal(inherited.available, true);
  });

  it("creates, updates, reorders, authenticates, clears cooldown, and cleanly migrates on slot deletion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-slot-rpc-"));
    const fakeCli = join(dir, "fake-cli.mjs");
    writeFileSync(fakeCli, `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  console.log("0.99.0");
  process.exit(0);
}
if (process.argv.includes("login") && process.argv.includes("status")) {
  console.log(process.env.CODEX_HOME ? "Logged in via isolated CODEX_HOME" : "Logged in default");
  process.exit(0);
}
console.log("ok");
`);
    chmodSync(fakeCli, 0o755);

    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      // Seed default primary Codex, Droid, and Agy providers
      await engine.handle("runtime_provider_upsert", {
        id: "rt:codex",
        name: "Codex CLI",
        kind: "cli_process",
        preset: "codex",
        command: fakeCli,
        config: { promptMode: "arg", outputMode: "plain_text", argsTemplate: ["{{prompt}}"] },
        available: true,
      });
      await engine.handle("runtime_provider_upsert", {
        id: "rt:droid",
        name: "Factory Droid",
        kind: "cli_process",
        preset: "droid",
        command: fakeCli,
        config: {},
        available: true,
      });
      await engine.handle("runtime_provider_upsert", {
        id: "rt:agy",
        name: "Antigravity CLI",
        kind: "cli_process",
        preset: "agy",
        command: fakeCli,
        config: {},
        available: true,
      });
      // 1. Rejects multi-slot on unsupported desktop-bound engine (agy)
      await assert.rejects(
        () => engine.handle("runtime_slot_create", {
          preset: "agy",
          slotLabel: "二号",
          authMode: "custom_env",
          env: { FOO: "bar" },
        }),
        /暂不支持多账号隔离/,
      );

      // Removed tools cannot be reintroduced via slots, login or a manual path.
      for (const preset of ["gemini", "cursor", "iflow"]) {
        await assert.rejects(() => engine.handle("runtime_slot_create", {
          preset, slotLabel: "不再提供", authMode: "custom_env", env: { FOO: "bar" },
        }), /下架/);
        await assert.rejects(() => engine.handle("runtime_install_start", { preset }), /未找到引擎预设/);
        await assert.rejects(async () => engine.handle("runtime_login_start", { preset }), /未找到引擎预设/);
        await assert.rejects(() => engine.handle("runtime_setup_path", { preset, command: fakeCli }), /可执行文件/);
      }

      // 2. Rejects OAuth directory isolation on Droid (API Key only)
      await assert.rejects(
        () => engine.handle("runtime_slot_create", {
          preset: "droid",
          slotLabel: "二号",
          authMode: "oauth_isolated",
        }),
        /FACTORY_API_KEY/,
      );

      // 3. Creates Droid API Key slot & verifies auth status detects API key without interactive login
      const droidKeySlot = await engine.handle("runtime_slot_create", {
        preset: "droid",
        slotLabel: "API 备用",
        authMode: "api_key",
        poolRole: "fallback_only",
        env: { FACTORY_API_KEY: "cur_test_1234567890" },
      });
      assert.equal(droidKeySlot.preset, "droid");
      assert.equal(droidKeySlot.config.poolRole, "fallback_only");
      assert.equal(droidKeySlot.config.env.FACTORY_API_KEY, "cur_test_1234567890");
      const authList = await engine.handle("runtime_auth_status", { force: true });
      const droidSlotAuth = authList.find((a) => a.providerId === droidKeySlot.id);
      assert.equal(droidSlotAuth?.status, "authenticated");

      // 4. Creates Codex isolated OAuth slot (bind-only: rejects fallback_only), verifies CODEX_HOME + config.toml seed + terminal login env
      await assert.rejects(
        () => engine.handle("runtime_slot_create", {
          preset: "codex",
          slotLabel: "非法兜底 OAuth",
          authMode: "oauth_isolated",
          poolRole: "fallback_only",
        }),
        /独立 OAuth 槽位仅用于按伙伴独立绑定/,
      );
      const codexWorkSlot = await engine.handle("runtime_slot_create", {
        preset: "codex",
        slotLabel: "公司 Pro",
        authMode: "oauth_isolated",
        poolRole: "active",
      });
      assert.ok(codexWorkSlot.id.startsWith("rt:codex:"));
      assert.equal(codexWorkSlot.name, "Codex · 公司 Pro");
      const isoDir = codexWorkSlot.config.isolatedDir;
      assert.ok(typeof isoDir === "string" && existsSync(join(isoDir, "config.toml")));
      assert.equal(codexWorkSlot.config.env.CODEX_HOME, isoDir);

      const termCmd = await engine.handle("runtime_terminal_login_command", {
        preset: "codex",
        providerId: codexWorkSlot.id,
      });
      assert.equal(termCmd.env?.CODEX_HOME, isoDir);
      if (process.platform === "win32") {
        assert.match(termCmd.display, /^& /);
        assert.doesNotMatch(termCmd.display, /CODEX_HOME/);
        assert.ok(!termCmd.display.includes(isoDir));
      } else {
        assert.ok(termCmd.display.includes("CODEX_HOME="));
      }

      // 5. Updates slot label, role (rejects fallback_only on oauth_isolated), envPatch (protected CODEX_HOME cannot be deleted by envPatch)
      await assert.rejects(
        () => engine.handle("runtime_slot_update", {
          providerId: codexWorkSlot.id,
          poolRole: "fallback_only",
        }),
        /独立 OAuth 槽位仅用于按伙伴独立绑定/,
      );
      const updatedSlot = await engine.handle("runtime_slot_update", {
        providerId: codexWorkSlot.id,
        slotLabel: "公司 Team",
        poolRole: "active",
        model: "gpt-5.4",
        envPatch: { CODEX_HOME: null, CUSTOM_TAG: "team-a" },
      });
      assert.equal(updatedSlot.name, "Codex · 公司 Team");
      assert.equal(updatedSlot.config.poolRole, "active");
      assert.equal(updatedSlot.config.model, "gpt-5.4");
      assert.equal(updatedSlot.config.env.CODEX_HOME, isoDir, "protected isolation env must stay intact");
      assert.equal(updatedSlot.config.env.CUSTOM_TAG, "team-a");

      // 6. Pool settings update + slot reordering
      const poolUpdated = await engine.handle("runtime_pool_settings_update", {
        preset: "codex",
        strategy: "round_robin",
        stickySession: false,
        lowQuotaThresholdPct: 12,
        defaultCooldownMinutes: 15,
        slotOrder: [codexWorkSlot.id, "rt:codex"],
      });
      assert.equal(poolUpdated.settings.byPreset.codex.strategy, "round_robin");
      assert.equal(poolUpdated.settings.byPreset.codex.stickySession, false);
      assert.equal(poolUpdated.settings.byPreset.codex.lowQuotaThresholdPct, 12);
      assert.equal(poolUpdated.settings.byPreset.codex.defaultCooldownMinutes, 15);
      const providersAfterOrder = await engine.handle("runtime_providers_list", {});
      assert.equal(providersAfterOrder.find((p) => p.id === codexWorkSlot.id).config.poolOrder, 0);
      assert.equal(providersAfterOrder.find((p) => p.id === "rt:codex").config.poolOrder, 10);

      // 7. Cooldown clear RPC
      engine.runtimeQuota.recordRateLimitAlert(codexWorkSlot.id, {
        message: "429 too many requests",
        detectedAt: Date.now(),
      }, 15 * 60_000);
      const stateDuringCooldown = await engine.handle("runtime_pool_settings_get", {});
      assert.equal(stateDuringCooldown.slotStates[codexWorkSlot.id].status, "rate_limited");
      assert.ok(stateDuringCooldown.slotStates[codexWorkSlot.id].cooldownUntil > Date.now());
      const stateCleared = await engine.handle("runtime_slot_clear_cooldown", { providerId: codexWorkSlot.id });
      assert.equal(stateCleared.slotStates[codexWorkSlot.id].status, "ok");

      // 8. Bind an agent + session to the additional slot, then delete the slot -> migrates cleanly & removes isolatedDir
      const agent = store.workspace.upsertAgent({
        id: "agent:pinned-dev",
        name: "绑定测试伙伴",
        runtimeProviderId: codexWorkSlot.id,
        runtimeOverride: { model: "gpt-5.4", pinProviderSlot: true },
        systemPrompt: "test",
      });
      const channel = store.workspace.listChannels()[0];
      store.workspace.upsertSession({
        channelId: channel.id,
        agentId: agent.id,
        runtimeProviderId: codexWorkSlot.id,
        externalSessionId: "ext-sess-123",
        cwd: dir,
      });

      const deleted = await engine.handle("runtime_slot_delete", { providerId: codexWorkSlot.id });
      assert.equal(deleted.id, codexWorkSlot.id);
      assert.equal(deleted.migratedAgentCount, 1);
      assert.equal(existsSync(isoDir), false, "managed isolatedDir should be deleted with the slot");

      const migratedAgent = store.workspace.getAgent(agent.id);
      assert.equal(migratedAgent.runtimeProviderId, "rt:codex");
      assert.equal(migratedAgent.runtimeOverride?.pinProviderSlot, undefined);
      assert.equal(migratedAgent.runtimeOverride?.model, "gpt-5.4");
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rotates across same-preset slots end-to-end with isolated env, preserves model override, and fails over mid-run on 429", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-slot-e2e-"));
    const traceFile = join(dir, "invocations.jsonl");
    const mockCli = join(dir, "mock-slot-cli.mjs");
    writeFileSync(mockCli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log("1.0.0");
  process.exit(0);
}
const tag = process.env.SLOT_TAG || "default";
appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ tag, args }) + "\\n");
if (process.env.FORCE_429 === "1") {
  console.error("HTTP 429 rate limit exceeded, try again later");
  process.exit(1);
}
console.log("SLOT_OK:" + tag);
`);
    chmodSync(mockCli, 0o755);

    const store = new AgentStore(dir);
    store.workspace.setWorkspaceSettingJson("os_sandbox_settings", { enabled: false });
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      await engine.handle("system_assistant_settings_update", {
        autoGenerateTitle: false,
        autoCurateOverview: false,
        autoCurateProjectWiki: false,
      });
      await engine.handle("runtime_provider_upsert", {
        id: "rt:droid",
        name: "Factory Droid",
        kind: "cli_process",
        preset: "droid",
        command: mockCli,
        config: {
          argsTemplate: ["-m", "{{model}}", "{{prompt}}"],
          promptMode: "arg",
          outputMode: "plain_text",
          poolOrder: 0,
          env: { SLOT_TAG: "primary" },
        },
        available: true,
      });

      const slot2 = await engine.handle("runtime_slot_create", {
        preset: "droid",
        slotLabel: "二号 Key",
        authMode: "api_key",
        poolRole: "active",
        command: mockCli,
        env: { FACTORY_API_KEY: "fk-slot-2", SLOT_TAG: "slot2" },
      });
      // Override argsTemplate so mock script works in plain_text mode
      await engine.handle("runtime_provider_upsert", {
        id: slot2.id,
        name: slot2.name,
        kind: "cli_process",
        preset: "droid",
        command: mockCli,
        config: {
          ...slot2.config,
          argsTemplate: ["-m", "{{model}}", "{{prompt}}"],
          promptMode: "arg",
          outputMode: "plain_text",
        },
        available: true,
      });

      await engine.handle("runtime_pool_settings_update", {
        preset: "droid",
        strategy: "round_robin",
        stickySession: false,
      });

      const agent = store.workspace.upsertAgent({
        id: "agent:rotator",
        name: "轮换伙伴",
        runtimeProviderId: "rt:droid",
        runtimeOverride: { model: "claude-sonnet-4-5" },
        workspacePolicy: "isolated_dir",
      });

      const runMatterAndWait = async (title) => {
        const created = await engine.handle("matter_create", {
          title,
          text: `任务 ${title}`,
          ownerAgentId: agent.id,
        });
        const rootId = created.task.id;
        for (let i = 0; i < 60; i++) {
          const detail = store.getMatterXray(rootId);
          if (detail.matter.task.status === "completed" || detail.matter.task.status === "failed") {
            return detail;
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        throw new Error(`Timed out waiting for matter ${title}`);
      };

      const d1 = await runMatterAndWait("轮换任务一");
      const d2 = await runMatterAndWait("轮换任务二");
      assert.equal(d1.matter.task.status, "completed", d1.matter.task.error);
      assert.equal(d2.matter.task.status, "completed", d2.matter.task.error);

      const invocations = readFileSync(traceFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(invocations.length, 2);
      assert.deepEqual(invocations.map((i) => i.tag), ["primary", "slot2"]);
      // Both slots must preserve the agent's model override because they share the same preset
      assert.ok(invocations[0].args.includes("claude-sonnet-4-5"));
      assert.ok(invocations[1].args.includes("claude-sonnet-4-5"));

      // Now force primary slot to 429 mid-run -> automatically hands off to slot2 and puts primary into cooldown
      await engine.handle("runtime_slot_update", {
        providerId: "rt:droid",
        envPatch: { FORCE_429: "1" },
      });
      const d3 = await runMatterAndWait("限流自动接力");
      assert.equal(d3.matter.task.status, "completed", d3.matter.task.error);
      const poolAfter429 = await engine.handle("runtime_pool_settings_get", {});
      assert.equal(poolAfter429.slotStates["rt:droid"].status, "rate_limited");
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strict compliance quota probing: skips passive background probes on oauth_isolated slots and serializes same-preset probes", async () => {
    const events = [];
    let inflightCodex = 0;
    let maxConcurrentCodex = 0;

    const codexDefault = makeProvider("rt:codex", "codex", { name: "Codex CLI", config: {} });
    const codexApi = makeProvider("rt:codex:api", "codex", {
      name: "Codex · API",
      config: { authMode: "api_key", env: { OPENAI_API_KEY: "sk-1" } },
    });
    const codexIso = makeProvider("rt:codex:work", "codex", {
      name: "Codex · 公司",
      config: { authMode: "oauth_isolated", isolatedDir: "/tmp/codex-work" },
    });

    const quota = new RuntimeQuotaService({
      getLocalUsageByProvider: () => ({}),
      codexProbeOverride: async (provider) => {
        inflightCodex += 1;
        maxConcurrentCodex = Math.max(maxConcurrentCodex, inflightCodex);
        events.push(`probe:${provider.id}`);
        await new Promise((r) => setTimeout(r, 20));
        inflightCodex -= 1;
        return {
          account: { type: provider.id === codexApi.id ? "apiKey" : "chatgpt", planType: "plus" },
          rateLimits: {},
        };
      },
    });

    // Bulk refresh skips codexIso remote probe and serializes codexDefault -> codexApi
    const bulk = await quota.getQuotaStatuses([codexDefault, codexApi, codexIso], { force: true });
    assert.equal(bulk.length, 3);
    assert.deepEqual(events, ["probe:rt:codex", "probe:rt:codex:api"]);
    assert.equal(maxConcurrentCodex, 1, "same-preset probes must be serialized");
    const isoBulk = bulk.find((s) => s.providerId === codexIso.id);
    assert.equal(isoBulk?.coverage, "local_only");
    assert.ok(isoBulk?.note?.includes("后台自动探活"));

    // Explicit per-slot refresh DOES probe codexIso on demand
    const targeted = await quota.getQuotaStatuses([codexDefault, codexApi, codexIso], {
      force: true,
      providerId: codexIso.id,
    });
    assert.equal(targeted.length, 1);
    assert.equal(targeted[0].providerId, codexIso.id);
    assert.deepEqual(events, ["probe:rt:codex", "probe:rt:codex:api", "probe:rt:codex:work"]);
  });
});

describe("cross-engine override model isolation (independent verify / retry with runtime)", () => {
  it("never contaminates overrideProviderId target or its health probe with primary engine's model", () => {
    const scheduler = new RuntimePoolScheduler();
    const codexPrimary = makeProvider("codex", "codex", { name: "Codex", config: { model: "gpt-5.4" } });
    const codexSibling = makeProvider("codex:slot2", "codex", { name: "Codex Slot 2" });
    const claudeOverride = makeProvider("claude-code", "claude", { name: "Claude Code" });
    const allProviders = [codexPrimary, codexSibling, claudeOverride];

    // 1. Without failover rules (!matchedRule?.backups.length branch)
    const healthChecks = [];
    const noFailover = scheduler.resolveEngineProviderChain({
      primaryProviderId: codexPrimary.id,
      primaryModel: "gpt-5.4",
      overrideProviderId: claudeOverride.id,
      allProviders,
      getHealth: (provider, model) => {
        healthChecks.push({ providerId: provider.id, model });
        return { providerId: provider.id, status: "ok" };
      },
      advanceCursor: false,
    });

    const claudeTarget = noFailover.targets.find((t) => t.provider.id === claudeOverride.id);
    assert.ok(claudeTarget, "override provider target must be present");
    assert.equal(claudeTarget.model, undefined, "Claude override target MUST NOT inherit Codex model 'gpt-5.4'");
    const codexTarget = noFailover.targets.find((t) => t.provider.id === codexPrimary.id);
    assert.equal(codexTarget?.model, "gpt-5.4", "bound Codex provider keeps its primary model");

    assert.ok(
      healthChecks.filter((h) => h.providerId === claudeOverride.id).every((h) => h.model === undefined),
      "getHealth for cross-engine override MUST NOT receive Codex primaryModel",
    );

    // Also verify cross-engine health probe when failover rule evaluates Claude backup (no backup model specified)
    const crossBackupSettings = normalizeRuntimePoolSettings({
      failoverByEngine: {
        "preset:codex": {
          rules: [{
            id: "codex-to-claude",
            sourceModels: ["gpt-5.4"],
            backups: [{ engineKey: "preset:claude" }],
            reservePercent: 10,
          }],
        },
      },
    });
    const crossHealthChecks = [];
    const crossRes = scheduler.resolveEngineProviderChain({
      primaryProviderId: codexPrimary.id,
      primaryModel: "gpt-5.4",
      allProviders,
      poolSettings: crossBackupSettings,
      getHealth: (provider, model) => {
        crossHealthChecks.push({ providerId: provider.id, model });
        return { providerId: provider.id, status: "ok" };
      },
      advanceCursor: false,
    });
    assert.equal(crossRes.targets.find((t) => t.provider.id === claudeOverride.id)?.model, undefined);
    const claudeCrossChecks = crossHealthChecks.filter((h) => h.providerId === claudeOverride.id);
    assert.ok(claudeCrossChecks.length > 0);
    assert.ok(
      claudeCrossChecks.every((h) => h.model === undefined),
      "cross-engine backup health check MUST NOT receive Codex primaryModel",
    );

    // End-to-end resolveRuntimeAttempt must NOT attach { model: "gpt-5.4" } to Claude attempt
    const codexOwner = {
      id: "agent:dev",
      name: "研发",
      runtimeProviderId: codexPrimary.id,
      runtimeOverride: { model: "gpt-5.4" },
    };
    const attempt = resolveRuntimeAttempt(codexOwner, claudeTarget, codexPrimary, { byPreset: {} });
    assert.equal(attempt.agent.runtimeProviderId, claudeOverride.id);
    assert.equal(attempt.agent.runtimeOverride, undefined);
    assert.equal(attempt.model, undefined);

    // 2. With failover rules active (overrideProviderId failover branch)
    const failoverSettings = normalizeRuntimePoolSettings({
      failoverByEngine: {
        "preset:codex": {
          rules: [{
            id: "codex-fb",
            sourceModels: ["gpt-5.4"],
            backups: [{ engineKey: "preset:codex", model: "gpt-5.4-mini" }],
            reservePercent: 10,
          }],
        },
      },
    });
    const healthChecks2 = [];
    const withFailover = scheduler.resolveEngineProviderChain({
      primaryProviderId: codexPrimary.id,
      primaryModel: "gpt-5.4",
      overrideProviderId: claudeOverride.id,
      allProviders,
      poolSettings: failoverSettings,
      getHealth: (provider, model) => {
        healthChecks2.push({ providerId: provider.id, model });
        return { providerId: provider.id, status: "ok" };
      },
      advanceCursor: false,
    });
    assert.equal(withFailover.targets[0]?.provider.id, claudeOverride.id);
    assert.equal(withFailover.targets[0]?.model, undefined, "override target in failover branch must NOT inherit 'gpt-5.4'");
    assert.ok(
      healthChecks2.filter((h) => h.providerId === claudeOverride.id).every((h) => h.model === undefined),
      "getHealth for cross-engine override in failover branch must receive undefined model",
    );

    // 3. Same-engine pooled sibling override STILL preserves primaryModel
    const sameEngineOverride = scheduler.resolveEngineProviderChain({
      primaryProviderId: codexPrimary.id,
      primaryModel: "gpt-5.4",
      overrideProviderId: codexSibling.id,
      allProviders,
      advanceCursor: false,
    });
    assert.equal(sameEngineOverride.targets[0]?.provider.id, codexSibling.id);
    assert.equal(sameEngineOverride.targets[0]?.model, "gpt-5.4", "same-engine slot keeps primaryModel");
  });
});
