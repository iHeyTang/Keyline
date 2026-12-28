import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatCompactModelLabel, resolveRuntimeInheritance } from "./runtime-inheritance.ts";

const PROVIDERS = [
  {
    id: "rt:codex",
    kind: "cli_process",
    preset: "codex",
    name: "Codex CLI",
    available: true,
    config: { model: "gpt-5.4" },
  },
  {
    id: "rt:claude",
    kind: "cli_process",
    preset: "claude",
    name: "Claude Code CLI",
    available: true,
    config: { model: "claude-sonnet-4-6" },
  },
  {
    id: "rt:keyline",
    kind: "acp_local",
    preset: "keyline",
    name: "Keyline AI",
    available: true,
    config: {},
  },
];

const PARTNER = {
  id: "agent:chief",
  name: "幕僚长",
  runtimeProviderId: "rt:codex",
  runtimeOverride: { model: "gpt-5.4", reasoningEffort: "high" },
  reasoningEffort: "high",
};

const SPACE = {
  id: "proj:writing",
  name: "内容方案空间",
  runtimeProviderId: "rt:claude",
  runtimeOverride: { model: "claude-sonnet-4-6", reasoningEffort: "medium" },
};

test("resolveRuntimeInheritance follows strict 3-tier precedence: task > space > partner", () => {
  // 1. No space override, no task override -> Partner global default
  const fromPartner = resolveRuntimeInheritance({
    providers: PROVIDERS,
    partner: PARTNER,
  });
  assert.equal(fromPartner.source, "partner");
  assert.equal(fromPartner.effectiveProviderId, "rt:codex");
  assert.equal(fromPartner.effectiveModel, "gpt-5.4");
  assert.equal(fromPartner.effectiveReasoningEffort, "high");
  assert.equal(fromPartner.isOverridden, false);

  // 2. Space configured, no task override -> inherits Space engine + model + effort
  const fromSpace = resolveRuntimeInheritance({
    providers: PROVIDERS,
    space: SPACE,
    partner: PARTNER,
  });
  assert.equal(fromSpace.source, "space");
  assert.equal(fromSpace.effectiveProviderId, "rt:claude");
  assert.equal(fromSpace.effectiveModel, "claude-sonnet-4-6");
  assert.equal(fromSpace.effectiveReasoningEffort, "medium");
  assert.equal(fromSpace.isOverridden, false);
  assert.equal(fromSpace.spaceName, "内容方案空间");

  // 3. Task switches engine to Keyline AI without specifying model -> MUST NOT leak Space/Partner model
  const crossEngine = resolveRuntimeInheritance({
    providers: PROVIDERS,
    space: SPACE,
    partner: PARTNER,
    override: { runtimeProviderId: "rt:keyline" },
  });
  assert.equal(crossEngine.source, "task");
  assert.equal(crossEngine.isOverridden, true);
  assert.equal(crossEngine.effectiveProviderId, "rt:keyline");
  assert.equal(crossEngine.effectiveModel, "");
  assert.equal(crossEngine.effectiveReasoningEffort, "");

  // 4. Task overrides model + effort on the inherited Space engine
  const modelOverride = resolveRuntimeInheritance({
    providers: PROVIDERS,
    space: SPACE,
    partner: PARTNER,
    override: {
      runtimeProviderId: "rt:claude",
      runtimeModel: "claude-opus-4-6",
      reasoningEffort: "high",
    },
  });
  assert.equal(modelOverride.source, "task");
  assert.equal(modelOverride.isOverridden, true);
  assert.equal(modelOverride.effectiveProviderId, "rt:claude");
  assert.equal(modelOverride.effectiveModel, "claude-opus-4-6");
  assert.equal(modelOverride.effectiveReasoningEffort, "high");

  // 5. Explicit values equal to inherited Space default do not mark as overridden
  const identical = resolveRuntimeInheritance({
    providers: PROVIDERS,
    space: SPACE,
    partner: PARTNER,
    override: {
      runtimeProviderId: "rt:claude",
      runtimeModel: "claude-sonnet-4-6",
      reasoningEffort: "medium",
    },
  });
  assert.equal(identical.isOverridden, false);
  assert.equal(identical.source, "space");
});

test("formatCompactModelLabel keeps long vendor-prefixed model names concise", () => {
  assert.equal(formatCompactModelLabel("gpt-5.4"), "gpt-5.4");
  assert.equal(formatCompactModelLabel("anthropic/claude-opus-4-6-20261201"), "claude-opus-4-6-20261201");
  assert.equal(formatCompactModelLabel("anthropic/claude-opus-4-6-extended-preview"), "claude-opus-4-6-extend…");
  assert.equal(formatCompactModelLabel("models/gemini-2.5-pro", "Gemini 2.5 Pro"), "Gemini 2.5 Pro");
});

test("ComposerRuntimePicker and Space/Schedule RuntimeEngineModelField are wired into desktop surfaces", () => {
  const xraySrc = readFileSync(new URL("../panels/MatterXrayView.tsx", import.meta.url), "utf8");
  const workspaceSrc = readFileSync(new URL("../panels/AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  const projectModalSrc = readFileSync(new URL("../panels/ProjectEditorModal.tsx", import.meta.url), "utf8");

  assert.match(xraySrc, /<ComposerRuntimePicker\b/);
  assert.match(workspaceSrc, /<ComposerRuntimePicker\b/);
  assert.match(workspaceSrc, /"matter_set_runtime"/);
  assert.match(workspaceSrc, /<RuntimeEngineModelField[\s\S]*showReasoningControl/);
  assert.match(projectModalSrc, /<RuntimeEngineModelField[\s\S]*showReasoningControl/);
  assert.match(projectModalSrc, /runtimeOverride:/);
});
