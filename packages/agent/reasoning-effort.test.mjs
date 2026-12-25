import test from "node:test";
import assert from "node:assert/strict";
import { normalizeReasoningEffort } from "./protocol.ts";
import {
  clampReasoningEffortForModel,
  formatDefaultReasoningEffortLabel,
  formatReasoningEffortLabel,
  providerSupportsReasoningEffort,
  resolveEffectiveReasoningEffort,
  resolveModelReasoningEffortSpec,
} from "./reasoning-effort.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";

const codexProvider = {
  id: "codex-cli",
  preset: "codex",
  command: "codex",
  kind: "cli_process",
  config: {},
};

const claudeProvider = {
  id: "claude-cli",
  preset: "claude",
  command: "claude",
  kind: "cli_process",
  config: {},
};

const keylineProvider = {
  id: KEYLINE_RUNTIME_ID,
  preset: "keyline",
  kind: "keyline_ai",
  config: {},
};

const agyProvider = {
  id: "agy-cli",
  preset: "agy",
  command: "agy",
  kind: "cli_process",
  config: {},
};

const geminiProvider = {
  id: "gemini-cli",
  preset: "gemini",
  command: "gemini",
  kind: "cli_process",
  config: {},
};

test("normalizeReasoningEffort preserves native upstream effort tokens and drops auto/default", () => {
  assert.equal(normalizeReasoningEffort("low"), "low");
  assert.equal(normalizeReasoningEffort("medium"), "medium");
  assert.equal(normalizeReasoningEffort("high"), "high");
  assert.equal(normalizeReasoningEffort("xhigh"), "xhigh");
  assert.equal(normalizeReasoningEffort("max"), "max");
  assert.equal(normalizeReasoningEffort("ultra"), "ultra");
  assert.equal(normalizeReasoningEffort("persistent"), "persistent");
  assert.equal(normalizeReasoningEffort("minimal"), "minimal");
  assert.equal(normalizeReasoningEffort("none"), "off");
  assert.equal(normalizeReasoningEffort("off"), "off");
  assert.equal(normalizeReasoningEffort("auto"), undefined);
  assert.equal(normalizeReasoningEffort("default"), undefined);
  assert.equal(normalizeReasoningEffort(""), undefined);
  assert.equal(normalizeReasoningEffort("bad value!"), undefined);
});

test("providerSupportsReasoningEffort includes codex, claude, keyline and excludes agy & gemini", () => {
  assert.equal(providerSupportsReasoningEffort(codexProvider), true);
  assert.equal(providerSupportsReasoningEffort(claudeProvider), true);
  assert.equal(providerSupportsReasoningEffort(keylineProvider), true);
  assert.equal(providerSupportsReasoningEffort(agyProvider), false);
  assert.equal(providerSupportsReasoningEffort(geminiProvider), false);
});

test("resolveModelReasoningEffortSpec preserves full live Codex efforts, defaultEffort, and descriptions", () => {
  const catalog = {
    providerId: "codex-cli",
    source: "live_cli",
    models: [
      {
        id: "gpt-6.3-astra",
        displayName: "GPT-6.3-Astra",
        isDefault: true,
        supportsReasoning: true,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
        reasoningEffortDescriptions: {
          low: "Fast responses with lighter reasoning",
          ultra: "Maximum reasoning with automatic task delegation",
        },
      },
      {
        id: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol",
        supportsReasoning: true,
        defaultReasoningEffort: "low",
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      },
    ],
  };

  const sol = resolveModelReasoningEffortSpec({ provider: codexProvider, modelId: "gpt-6.2-sol", catalog });
  assert.deepEqual(sol.supported, ["low", "medium", "high", "xhigh", "max", "ultra"]);
  assert.equal(sol.defaultEffort, "low");

  const def = resolveModelReasoningEffortSpec({ provider: codexProvider, catalog });
  assert.deepEqual(def.supported, ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  assert.equal(def.defaultEffort, "medium");
  assert.equal(def.descriptions?.ultra, "Maximum reasoning with automatic task delegation");
});

test("resolveModelReasoningEffortSpec handles Claude 5-tier models, Haiku 3-tier, and Keyline DeepSeek exclusion", () => {
  const sonnet = resolveModelReasoningEffortSpec({ provider: claudeProvider, modelId: "sonnet" });
  assert.deepEqual(sonnet.supported, ["low", "medium", "high", "xhigh", "max"]);

  const haiku = resolveModelReasoningEffortSpec({ provider: claudeProvider, modelId: "haiku" });
  assert.deepEqual(haiku.supported, ["low", "medium", "high"]);

  const deepseek = resolveModelReasoningEffortSpec({ provider: keylineProvider, modelId: "deepseek-reasoner" });
  assert.deepEqual(deepseek.supported, []);

  const agy = resolveModelReasoningEffortSpec({ provider: agyProvider, modelId: "gemini-4-neon-high" });
  assert.deepEqual(agy.supported, []);
});

test("resolveEffectiveReasoningEffort leaves unset as undefined and clamps incompatible effort cleanly", () => {
  assert.equal(
    resolveEffectiveReasoningEffort({
      provider: codexProvider,
      agent: {},
      modelId: "gpt-6.2-sol",
    }),
    undefined,
  );

  // Explicit ultra on Codex stays ultra when model supports it
  const codexCatalog = {
    providerId: "codex-cli",
    source: "live_cli",
    models: [
      {
        id: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol",
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      },
    ],
  };
  assert.equal(
    resolveEffectiveReasoningEffort({
      provider: codexProvider,
      agent: { runtimeOverride: { reasoningEffort: "ultra" } },
      modelId: "gpt-6.2-sol",
      catalog: codexCatalog,
    }),
    "ultra",
  );

  // Clamping max on Haiku steps down to high
  assert.equal(
    resolveEffectiveReasoningEffort({
      provider: claudeProvider,
      agent: { runtimeOverride: { reasoningEffort: "max" } },
      modelId: "haiku",
    }),
    "high",
  );

  // Provider default inherits when partner leaves it unset
  assert.equal(
    resolveEffectiveReasoningEffort({
      provider: { ...codexProvider, config: { reasoningEffort: "xhigh" } },
      agent: {},
      modelId: "gpt-6.2-sol",
      catalog: codexCatalog,
    }),
    "xhigh",
  );

  // Legacy "auto" stored on disk cleanly yields undefined (native default)
  assert.equal(
    resolveEffectiveReasoningEffort({
      provider: codexProvider,
      agent: { runtimeOverride: { reasoningEffort: "auto" } },
    }),
    undefined,
  );

  assert.equal(clampReasoningEffortForModel("off", ["low", "medium", "high"]), "low");
});

test("formatReasoningEffortLabel and formatDefaultReasoningEffortLabel stay faithful to native names", () => {
  assert.equal(formatReasoningEffortLabel("low", "zh"), "Low");
  assert.equal(formatReasoningEffortLabel("xhigh", "zh"), "XHigh");
  assert.equal(formatReasoningEffortLabel("max", "zh"), "Max");
  assert.equal(formatReasoningEffortLabel("ultra", "zh"), "Ultra");
  assert.equal(formatReasoningEffortLabel("persistent", "zh"), "Persistent");
  assert.equal(formatReasoningEffortLabel("off", "zh"), "关闭");
  assert.equal(formatReasoningEffortLabel("off", "en"), "Off");

  assert.equal(
    formatDefaultReasoningEffortLabel({ scope: "partner", modelDefaultEffort: "low", locale: "zh" }),
    "沿用默认（Low）",
  );
  assert.equal(
    formatDefaultReasoningEffortLabel({ scope: "partner", engineEffort: "high", modelDefaultEffort: "low", locale: "zh" }),
    "跟随引擎（High）",
  );
  assert.equal(
    formatDefaultReasoningEffortLabel({ scope: "engine", modelDefaultEffort: "medium", locale: "zh" }),
    "引擎默认（Medium）",
  );
  assert.equal(
    formatDefaultReasoningEffortLabel({ scope: "engine", locale: "en" }),
    "Engine default",
  );
});
