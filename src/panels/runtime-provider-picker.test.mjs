import test from "node:test";
import assert from "node:assert/strict";
import {
  cliModelPresetsForProvider,
  filterRuntimeProviders,
  readAgentModelOverride,
  selectVisibleRuntimeProviders,
  withAgentModelOverride,
} from "./runtime-provider-picker.ts";

function makeProvider(id, overrides = {}) {
  return {
    id,
    kind: id === "builtin-api" ? "builtin_api" : "cli_process",
    name: overrides.name ?? id,
    available: overrides.available ?? true,
    preset: overrides.preset,
    command: overrides.command,
    detectedVersion: overrides.detectedVersion,
  };
}

test("shows all providers inline when count is 6 or fewer", () => {
  const providers = [
    makeProvider("builtin-api", { name: "Keyline 内置 API" }),
    makeProvider("rt:codex", { name: "Codex CLI" }),
    makeProvider("rt:claude", { name: "Claude Code CLI" }),
    makeProvider("rt:gemini", { name: "Gemini CLI" }),
    makeProvider("rt:agy", { name: "Antigravity CLI" }),
    makeProvider("rt:opencode", { name: "OpenCode (ACP)" }),
  ];

  const result = selectVisibleRuntimeProviders(providers, "rt:opencode");
  assert.equal(result.visible.length, 6);
  assert.equal(result.overflowCount, 0);
});

test("caps inline grid at 5 engines + overflow when more than 6 and pins selected engine", () => {
  const providers = [
    makeProvider("builtin-api", { name: "Keyline 内置 API" }),
    makeProvider("rt:codex", { name: "Codex CLI", available: true }),
    makeProvider("rt:claude", { name: "Claude Code CLI", available: true }),
    makeProvider("rt:gemini", { name: "Gemini CLI", available: true }),
    makeProvider("rt:agy", { name: "Antigravity CLI", available: true }),
    makeProvider("rt:opencode", { name: "OpenCode (ACP)", available: true }),
    makeProvider("rt:custom-aider", { name: "Aider", available: false }),
    makeProvider("rt:custom-goose", { name: "Goose", available: true }),
  ];

  const defaultResult = selectVisibleRuntimeProviders(providers, "builtin-api");
  assert.equal(defaultResult.visible.length, 5);
  assert.equal(defaultResult.overflowCount, 3);
  assert.deepEqual(
    defaultResult.visible.map((p) => p.id),
    ["builtin-api", "rt:codex", "rt:claude", "rt:gemini", "rt:agy"],
  );

  // Selecting an overflow provider promotes it into slot 5 so selection stays visible
  const promoted = selectVisibleRuntimeProviders(providers, "rt:custom-aider");
  assert.equal(promoted.visible.length, 5);
  assert.equal(promoted.overflowCount, 3);
  assert.equal(promoted.visible[4].id, "rt:custom-aider");
});

test("filters providers by search query and ready status", () => {
  const providers = [
    makeProvider("builtin-api", { name: "Keyline 内置 API", available: true }),
    makeProvider("rt:codex", { name: "Codex CLI", command: "/opt/homebrew/bin/codex", detectedVersion: "0.135.0", available: true }),
    makeProvider("rt:claude", { name: "Claude Code CLI", command: "claude", available: false }),
  ];

  const readyWithoutKey = filterRuntimeProviders(providers, "", "ready", { hasApiKey: false });
  assert.deepEqual(readyWithoutKey.map((p) => p.id), ["rt:codex"]);

  const readyWithKey = filterRuntimeProviders(providers, "", "ready", { hasApiKey: true });
  assert.deepEqual(readyWithKey.map((p) => p.id), ["builtin-api", "rt:codex"]);

  const byCommand = filterRuntimeProviders(providers, "0.135", "all", { hasApiKey: false });
  assert.deepEqual(byCommand.map((p) => p.id), ["rt:codex"]);

  const byShortLabel = filterRuntimeProviders(providers, "claude code", "all", { hasApiKey: false });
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
