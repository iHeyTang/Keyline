import test from "node:test";
import assert from "node:assert/strict";
import {
  cliModelPresetsForProvider,
  filterRuntimeProviders,
  groupRuntimeProvidersByEngine,
  isBindOnlyOAuthSlot,
  isOAuthLikeSlot,
  readAgentModelOverride,
  readAgentPickerModelValue,
  readAgentPinProviderSlot,
  readAgentReasoningEffortOverride,
  readProviderAuthMode,
  readProviderSlotLabel,
  readProviderSlotRole,
  runtimeModelChoice,
  runtimeModelFromSearch,
  selectVisibleRuntimeProviders,
  sortRuntimeProvidersByReadiness,
  withAgentModelOverride,
  withAgentPinProviderSlot,
  withAgentReasoningEffort,
} from "./runtime-provider-picker.ts";

function makeProvider(id, overrides = {}) {
  return {
    id,
    kind: overrides.kind ?? (id === "builtin-api" ? "builtin_api" : "cli_process"),
    name: overrides.name ?? id,
    available: overrides.available ?? true,
    preset: overrides.preset,
    command: overrides.command,
    detectedVersion: overrides.detectedVersion,
  };
}

test("excludes builtin_api and shows all external CLI providers inline when count is 6 or fewer", () => {
  const providers = [
    makeProvider("builtin-api", { name: "Keyline 内置 API" }),
    makeProvider("rt:codex", { name: "Codex CLI" }),
    makeProvider("rt:claude", { name: "Claude Code CLI" }),
    makeProvider("rt:gemini", { name: "Gemini CLI" }),
    makeProvider("rt:agy", { name: "Antigravity CLI" }),
    makeProvider("rt:opencode", { name: "OpenCode (ACP)" }),
  ];

  const result = selectVisibleRuntimeProviders(providers, "rt:opencode");
  assert.equal(result.visible.length, 5);
  assert.equal(result.overflowCount, 0);
  assert.equal(result.visible.some((p) => p.kind === "builtin_api"), false);
});

test("caps inline grid at 5 engines + overflow when more than 6 and pins selected engine", () => {
  const providers = [
    makeProvider("rt:codex", { name: "Codex CLI", available: true }),
    makeProvider("rt:claude", { name: "Claude Code CLI", available: true }),
    makeProvider("rt:gemini", { name: "Gemini CLI", available: true }),
    makeProvider("rt:agy", { name: "Antigravity CLI", available: true }),
    makeProvider("rt:opencode", { name: "OpenCode (ACP)", available: true }),
    makeProvider("rt:custom-aider", { name: "Aider", available: false }),
    makeProvider("rt:custom-goose", { name: "Goose", available: true }),
  ];

  const defaultResult = selectVisibleRuntimeProviders(providers, "rt:codex");
  assert.equal(defaultResult.visible.length, 5);
  assert.equal(defaultResult.overflowCount, 2);
  assert.deepEqual(
    defaultResult.visible.map((p) => p.id),
    ["rt:codex", "rt:claude", "rt:gemini", "rt:agy", "rt:opencode"],
  );

  // Selecting an overflow provider promotes it into slot 5 so selection stays visible
  const promoted = selectVisibleRuntimeProviders(providers, "rt:custom-aider");
  assert.equal(promoted.visible.length, 5);
  assert.equal(promoted.overflowCount, 2);
  assert.equal(promoted.visible[4].id, "rt:custom-aider");
});

test("filters external CLI providers by search query and ready status", () => {
  const providers = [
    makeProvider("builtin-api", { name: "Keyline 内置 API", available: true }),
    makeProvider("rt:codex", { name: "Codex CLI", command: "/opt/homebrew/bin/codex", detectedVersion: "0.135.0", available: true }),
    makeProvider("rt:claude", { name: "Claude Code CLI", command: "claude", available: false }),
  ];

  const readyOnly = filterRuntimeProviders(providers, "", "ready");
  assert.deepEqual(readyOnly.map((p) => p.id), ["rt:codex"]);

  const allExternal = filterRuntimeProviders(providers, "", "all");
  assert.deepEqual(allExternal.map((p) => p.id), ["rt:codex", "rt:claude"]);

  const byCommand = filterRuntimeProviders(providers, "0.135", "all");
  assert.deepEqual(byCommand.map((p) => p.id), ["rt:codex"]);

  const byShortLabel = filterRuntimeProviders(providers, "claude code", "all");
  assert.deepEqual(byShortLabel.map((p) => p.id), ["rt:claude"]);
});

test("manages per-agent CLI model overrides and provider suggestions cleanly", () => {
  const codexSpec = cliModelPresetsForProvider(makeProvider("rt:codex", { preset: "codex", name: "Codex CLI" }));
  assert.ok(codexSpec.suggestions.includes("gpt-5.4"));

  const claudeSpec = cliModelPresetsForProvider(makeProvider("rt:claude", { preset: "claude", name: "Claude Code CLI" }));
  assert.ok(claudeSpec.suggestions.includes("sonnet"));

  assert.equal(readAgentModelOverride({ runtimeOverride: { model: " gpt-5.4 " } }), "gpt-5.4");
  assert.equal(readAgentModelOverride({}), "");

  assert.deepEqual(withAgentModelOverride({ env: { FOO: "1" } }, "gpt-5.4"), { env: { FOO: "1" }, model: "gpt-5.4" });
  assert.deepEqual(withAgentModelOverride({ env: { FOO: "1" }, model: "gpt-5.4" }, ""), { env: { FOO: "1" } });
  assert.equal(withAgentModelOverride({ model: "gpt-5.4" }, "  "), undefined);
});

test("WorkBuddy shows the CLI default name, accepts custom IDs and keeps the original model ID for execution", () => {
  const provider = makeProvider("rt:codebuddy", { preset: "codebuddy", name: "WorkBuddy CLI" });
  const cliModel = { id: "custom-local:my-model", displayName: "My Model" };
  const catalog = { providerId: provider.id, configuredDefault: cliModel.id, models: [cliModel] };
  assert.equal(runtimeModelChoice(provider, catalog, "").defaultHint, cliModel.displayName);
  assert.equal(runtimeModelChoice(provider, catalog, cliModel.id).label, cliModel.displayName);
  assert.equal(runtimeModelFromSearch(provider, catalog.models, "My Model"), cliModel.id);
  assert.equal(runtimeModelFromSearch(provider, [], " manual-model "), "manual-model");
  assert.equal(runtimeModelChoice(provider, catalog, "manual-model").invalid, false);
  assert.equal(withAgentModelOverride({ model: cliModel.id }, ""), undefined);
  assert.deepEqual(cliModelPresetsForProvider(provider).suggestions, []);
});

test("Keyline model choices follow the cloud default, allow pinning, and reject removed or foreign model IDs", () => {
  const provider = makeProvider("rt:keyline", { kind: "acp_local" });
  const other = makeProvider("rt:custom");
  const a = { id: "cloud-a", displayName: "Orchid" };
  const b = { id: "cloud-b", displayName: "Juniper" };
  const catalog = { providerId: provider.id, configuredDefault: b.id, models: [a, b] };
  const inherited = runtimeModelChoice(provider, catalog, " ");
  assert.equal(inherited.id, "");
  assert.equal(inherited.defaultHint, b.displayName);
  assert.match(inherited.label, /Juniper/);
  assert.equal(runtimeModelChoice(provider, catalog, a.id).label, a.displayName);
  assert.equal(runtimeModelChoice(provider, catalog, b.id).id, b.id);

  const changed = { ...catalog, configuredDefault: a.id, models: [a] };
  assert.equal(runtimeModelChoice(provider, changed, "").defaultHint, a.displayName);
  const staleDefault = { ...catalog, models: [a] };
  assert.equal(runtimeModelChoice(provider, staleDefault, "").invalid, true, "never silently reroute a stale default");
  assert.equal(runtimeModelChoice(provider, staleDefault, a.id).invalid, false);
  assert.equal(runtimeModelChoice(provider, changed, b.id).stale, true);
  assert.equal(runtimeModelChoice(provider, changed, b.id).invalid, true);
  assert.equal(runtimeModelChoice(provider, { ...catalog, providerId: other.id }, a.id).invalid, true);
  assert.equal(runtimeModelChoice(provider, null, b.id).stale, false, "loading must not erase a saved choice");
  assert.equal(runtimeModelChoice(provider, null, b.id).invalid, true);
  assert.equal(runtimeModelChoice(provider, null, "").invalid, false);
  assert.equal(runtimeModelChoice(other, null, "local-custom").invalid, false);
});

test("Enter selects a listed Keyline model only, while local engines retain custom IDs", () => {
  const provider = makeProvider("rt:keyline", { kind: "acp_local" });
  const models = [{id: "Model-A"}, {id: "Model-A-Pro"}];
  assert.equal(runtimeModelFromSearch(provider, models, "model"), undefined);
  assert.equal(runtimeModelFromSearch(provider, models, "model-a"), "Model-A");
  assert.equal(runtimeModelFromSearch(provider, [models[1]], "pro"), "Model-A-Pro");
  assert.equal(runtimeModelFromSearch(provider, [], "unlisted"), undefined);
  assert.equal(runtimeModelFromSearch(makeProvider("rt:custom"), [], " custom "), "custom");
});

test("sorts installed runtimes so ready engines appear above unauthenticated and unavailable ones", () => {
  const providers = [
    makeProvider("rt:missing", { name: "Missing CLI", available: false }),
    makeProvider("rt:codex", { name: "Codex CLI", available: true }),
    makeProvider("rt:claude", { name: "Claude Code CLI", available: true }),
    makeProvider("rt:agy", { name: "Antigravity CLI", available: true }),
    makeProvider("rt:dsh", { name: "dsh CLI", available: true }),
  ];

  const sorted = sortRuntimeProvidersByReadiness(providers, {
    "rt:codex": { status: "authenticated" },
    "rt:claude": { status: "unauthenticated" },
    "rt:agy": { status: "unknown" },
  });

  assert.deepEqual(
    sorted.map((p) => p.id),
    ["rt:codex", "rt:agy", "rt:dsh", "rt:claude", "rt:missing"],
  );
});

test("groups same-preset multi-slot providers cleanly and manages pinProviderSlot override", () => {
  const providers = [
    {
      ...makeProvider("rt:codex:work", { name: "Codex · 公司 Pro", preset: "codex", available: true }),
      config: { slotLabel: "公司 Pro", poolOrder: 10, poolRole: "active" },
      createdAt: 200,
    },
    {
      ...makeProvider("rt:codex", { name: "Codex CLI", preset: "codex", available: true }),
      config: { poolOrder: 0, poolRole: "active" },
      createdAt: 100,
    },
    {
      ...makeProvider("rt:codex:off", { name: "Codex · 停用", preset: "codex", available: true }),
      config: { slotLabel: "停用", poolOrder: 20, poolRole: "disabled" },
      createdAt: 300,
    },
    {
      ...makeProvider("rt:claude", { name: "Claude Code CLI", preset: "claude", available: true }),
      config: {},
      createdAt: 150,
    },
  ];

  const groups = groupRuntimeProvidersByEngine(providers);
  assert.equal(groups.length, 2);
  const codexGroup = groups.find((g) => g.preset === "codex");
  assert.ok(codexGroup);
  assert.equal(codexGroup.hasMultiSlots, true);
  assert.equal(codexGroup.primary.id, "rt:codex");
  assert.deepEqual(codexGroup.slots.map((s) => s.id), ["rt:codex", "rt:codex:work", "rt:codex:off"]);
  assert.deepEqual(codexGroup.enabledSlots.map((s) => s.id), ["rt:codex", "rt:codex:work"]);
  assert.equal(readProviderSlotLabel(codexGroup.slots[1]), "公司 Pro");
  assert.equal(readProviderSlotRole(codexGroup.slots[2]), "disabled");

  assert.equal(readAgentPinProviderSlot({ runtimeOverride: { pinProviderSlot: true } }), true);
  assert.equal(readAgentPinProviderSlot({}), false);
  assert.deepEqual(withAgentPinProviderSlot({ model: "gpt-5.4" }, true), { model: "gpt-5.4", pinProviderSlot: true });
  assert.deepEqual(withAgentPinProviderSlot({ model: "gpt-5.4", pinProviderSlot: true }, false), { model: "gpt-5.4" });
  assert.equal(withAgentPinProviderSlot({ pinProviderSlot: true }, false), undefined);
});

test("strict compliance grouping distinguishes bind-only oauth_isolated slots from compliant auto-pool slots", () => {
  const onlyOAuthProviders = [
    {
      ...makeProvider("rt:codex", { name: "Codex CLI", preset: "codex", available: true }),
      config: { poolOrder: 0, poolRole: "active" },
      createdAt: 100,
    },
    {
      ...makeProvider("rt:codex:work", { name: "Codex · 公司", preset: "codex", available: true }),
      config: { slotLabel: "公司", authMode: "oauth_isolated", poolOrder: 10, poolRole: "active" },
      createdAt: 200,
    },
  ];

  const oauthOnlyGroup = groupRuntimeProvidersByEngine(onlyOAuthProviders)[0];
  assert.ok(oauthOnlyGroup);
  assert.equal(oauthOnlyGroup.hasMultiSlots, true);
  assert.equal(oauthOnlyGroup.hasBindOnlyOAuthSlots, true);
  assert.equal(oauthOnlyGroup.hasAutoPool, false, "default + oauth_isolated must NOT advertise an auto-rotation pool");
  assert.deepEqual(oauthOnlyGroup.poolEligibleSlots.map((s) => s.id), ["rt:codex"]);
  assert.equal(readProviderAuthMode(onlyOAuthProviders[0]), "default");
  assert.equal(readProviderAuthMode(onlyOAuthProviders[1]), "oauth_isolated");
  assert.equal(isBindOnlyOAuthSlot(onlyOAuthProviders[1]), true);
  assert.equal(isOAuthLikeSlot(onlyOAuthProviders[0]), true);

  const withApiBackup = [
    ...onlyOAuthProviders,
    {
      ...makeProvider("rt:codex:api", { name: "Codex · API 兜底", preset: "codex", available: true }),
      config: {
        slotLabel: "API 兜底",
        authMode: "api_key",
        poolOrder: 20,
        poolRole: "fallback_only",
        env: { OPENAI_API_KEY: "sk-test" },
      },
      createdAt: 300,
    },
  ];
  const mixedGroup = groupRuntimeProvidersByEngine(withApiBackup)[0];
  assert.ok(mixedGroup);
  assert.equal(mixedGroup.hasAutoPool, true, "default + api_key fallback forms a compliant auto-pool");
  assert.deepEqual(mixedGroup.poolEligibleSlots.map((s) => s.id), ["rt:codex", "rt:codex:api"]);
  assert.equal(isOAuthLikeSlot(withApiBackup[2]), false);
});

test("model override strips legacy auto fields and preserves native reasoningEffort", () => {
  const keyline = makeProvider("rt:keyline", { kind: "acp_local", preset: "keyline", name: "Keyline AI" });

  // Legacy modelMode/auto sentinel degrade cleanly to engine default ""
  assert.equal(readAgentPickerModelValue({ runtimeProviderId: "rt:keyline" }), "");
  assert.equal(readAgentPickerModelValue({ runtimeOverride: { modelMode: "auto" } }), "");
  assert.equal(readAgentPickerModelValue({ runtimeOverride: { model: "__auto__" } }), "");

  // Saving cleans up legacy modelMode/autoBias fields while preserving explicit model
  const fixedOverride = withAgentModelOverride({ modelMode: "auto", autoBias: "quality" }, "gpt-6.2-sol");
  assert.deepEqual(fixedOverride, { model: "gpt-6.2-sol" });
  assert.equal(readAgentModelOverride({ runtimeOverride: fixedOverride }), "gpt-6.2-sol");

  // Clearing model returns undefined when no other override fields exist
  assert.equal(withAgentModelOverride({ model: "gpt-6.2-sol", modelMode: "auto" }, ""), undefined);

  // Native reasoning effort values (including max / ultra / persistent) round-trip cleanly
  const withUltra = withAgentReasoningEffort(fixedOverride, "ultra");
  assert.deepEqual(withUltra, { model: "gpt-6.2-sol", reasoningEffort: "ultra" });
  assert.equal(readAgentReasoningEffortOverride({ runtimeOverride: withUltra }), "ultra");
  assert.deepEqual(withAgentReasoningEffort(withUltra, ""), { model: "gpt-6.2-sol" });
  assert.deepEqual(withAgentReasoningEffort(withUltra, "auto"), { model: "gpt-6.2-sol" });

  // runtimeModelChoice treats legacy __auto__ as empty default choice
  const choice = runtimeModelChoice(keyline, null, "__auto__");
  assert.equal(choice.id, "");
  assert.equal(choice.invalid, false);
});
