import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_BUDGET_ROUTING_POLICY } from "./budget-router.ts";
import {
  DEFAULT_SYSTEM_ASSISTANT_SETTINGS,
  mergeSystemAssistantSettingsPatch,
  normalizeSystemAssistantSettings,
  resolveSystemAssistantRuntime,
} from "./system-assistant.ts";

function makeProvider(id, preset, available = true, config = {}) {
  return {
    id,
    name: `${preset} CLI`,
    kind: "cli_process",
    preset,
    command: preset,
    config,
    available,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeAgent(id, runtimeProviderId) {
  return {
    id,
    slug: id,
    name: id,
    description: "",
    avatar: { icon: "sparkles" },
    runtimeProviderId,
    systemPrompt: "heavy custom prompt",
    workspacePolicy: "isolated_dir",
    skillIds: ["some-skill"],
    extensionIds: [],
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true },
    memoryMode: "shared",
    maxConcurrency: 2,
    isBuiltin: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

test("normalizeSystemAssistantSettings and mergeSystemAssistantSettingsPatch handle provider/model lifecycle cleanly", () => {
  assert.deepEqual(normalizeSystemAssistantSettings(undefined), DEFAULT_SYSTEM_ASSISTANT_SETTINGS);

  const step1 = mergeSystemAssistantSettingsPatch(DEFAULT_SYSTEM_ASSISTANT_SETTINGS, {
    providerId: "claude-code",
    model: "haiku",
  });
  assert.deepEqual(step1, {
    providerId: "claude-code",
    model: "haiku",
    autoGenerateTitle: true,
    autoCurateOverview: true,
    autoCurateProjectWiki: true,
  });

  // Switching provider without specifying model clears stale model from previous provider
  const step2 = mergeSystemAssistantSettingsPatch(step1, {
    providerId: "gemini-cli",
  });
  assert.deepEqual(step2, {
    providerId: "gemini-cli",
    autoGenerateTitle: true,
    autoCurateOverview: true,
    autoCurateProjectWiki: true,
  });

  // Toggling autoCurateOverview keeps provider, model, and other toggles intact
  const step3 = mergeSystemAssistantSettingsPatch(
    { providerId: "gemini-cli", model: "gemini-2.5-flash", autoGenerateTitle: true, autoCurateOverview: true, autoCurateProjectWiki: true },
    { autoCurateOverview: false },
  );
  assert.deepEqual(step3, {
    providerId: "gemini-cli",
    model: "gemini-2.5-flash",
    autoGenerateTitle: true,
    autoCurateOverview: false,
    autoCurateProjectWiki: true,
  });

  // Toggling autoGenerateTitle independently keeps provider, model, and other toggles intact
  const step3b = mergeSystemAssistantSettingsPatch(step3, { autoGenerateTitle: false });
  assert.deepEqual(step3b, {
    providerId: "gemini-cli",
    model: "gemini-2.5-flash",
    autoGenerateTitle: false,
    autoCurateOverview: false,
    autoCurateProjectWiki: true,
  });

  // Toggling autoCurateProjectWiki independently keeps other settings intact
  const step3c = mergeSystemAssistantSettingsPatch(step3b, { autoCurateProjectWiki: false });
  assert.deepEqual(step3c, {
    providerId: "gemini-cli",
    model: "gemini-2.5-flash",
    autoGenerateTitle: false,
    autoCurateOverview: false,
    autoCurateProjectWiki: false,
  });

  // Resetting providerId to null clears both providerId and model
  const step4 = mergeSystemAssistantSettingsPatch(step3c, { providerId: null });
  assert.deepEqual(step4, { autoGenerateTitle: false, autoCurateOverview: false, autoCurateProjectWiki: false });
});

test("resolveSystemAssistantRuntime follows priority chain and isolates synthetic agent", () => {
  const claude = makeProvider("claude-code", "claude", true);
  const gemini = makeProvider("gemini-cli", "gemini", true, { model: "gemini-2.5-flash" });
  const codex = makeProvider("codex", "codex", false);
  const agent = makeAgent("dev", "claude-code");

  // 1. Explicit configured provider + model takes top priority
  const configured = resolveSystemAssistantRuntime({
    settings: { providerId: "claude-code", model: "haiku", autoGenerateTitle: true, autoCurateOverview: true, autoCurateProjectWiki: true },
    providers: [claude, gemini, codex],
    agents: [agent],
  });
  assert.equal(configured.summary.source, "configured");
  assert.equal(configured.provider?.id, "claude-code");
  assert.equal(configured.model, "haiku");
  assert.equal(configured.agent?.runtimeOverride?.model, "haiku");
  assert.equal(configured.agent?.systemPrompt, "");
  assert.equal(configured.agent?.mcpPolicy.team, false);

  // 2. Explicit provider without model inherits provider's own default without injecting hardcoded alias
  const configuredDefaultModel = resolveSystemAssistantRuntime({
    settings: { providerId: "gemini-cli", autoGenerateTitle: true, autoCurateOverview: true, autoCurateProjectWiki: true },
    providers: [claude, gemini],
    agents: [agent],
  });
  assert.equal(configuredDefaultModel.summary.source, "configured");
  assert.equal(configuredDefaultModel.provider?.id, "gemini-cli");
  assert.equal(configuredDefaultModel.model, undefined);
  assert.equal(configuredDefaultModel.agent?.runtimeOverride, undefined);
  assert.equal(configuredDefaultModel.summary.model, "gemini-2.5-flash");

  // 3. Unavailable configured provider falls back to economy policy provider
  const economyFallback = resolveSystemAssistantRuntime({
    settings: { providerId: "codex", model: "gpt-5-mini", autoGenerateTitle: true, autoCurateOverview: true, autoCurateProjectWiki: true },
    providers: [claude, gemini, codex],
    agents: [agent],
    budgetPolicy: {
      ...DEFAULT_BUDGET_ROUTING_POLICY,
      tieredRoutingEnabled: true,
      economyProviderId: "gemini-cli",
    },
  });
  assert.equal(economyFallback.summary.source, "economy_policy");
  assert.equal(economyFallback.provider?.id, "gemini-cli");
  assert.equal(economyFallback.model, "gemini-2.5-flash");

  // 4. Auto mode falls back to active agent provider, then first available
  const activeAgentFallback = resolveSystemAssistantRuntime({
    settings: { autoGenerateTitle: true, autoCurateOverview: true, autoCurateProjectWiki: true },
    providers: [gemini, claude],
    agents: [agent],
  });
  assert.equal(activeAgentFallback.summary.source, "active_agent");
  assert.equal(activeAgentFallback.provider?.id, "claude-code");

  // 5. No available providers returns none
  const none = resolveSystemAssistantRuntime({
    settings: { autoGenerateTitle: true, autoCurateOverview: true, autoCurateProjectWiki: true },
    providers: [codex],
    agents: [agent],
  });
  assert.equal(none.provider, null);
  assert.equal(none.summary.source, "none");
});
