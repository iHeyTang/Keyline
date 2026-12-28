import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_EXECUTION_SAFETY_MODE,
  EXECUTION_SAFETY_MODE_META,
  EXECUTION_SAFETY_MODE_ORDER,
  normalizeExecutionSafetyMode,
  resolveEffectiveSafetyMode,
  resolveSafetyModeEngineHint,
} from "./execution-safety-modes.ts";

test("all 5 execution safety modes are ordered from lowest to highest autonomy with consistent labels", () => {
  assert.deepEqual(EXECUTION_SAFETY_MODE_ORDER, [
    "readonly",
    "approve_high_risk",
    "workspace_write",
    "auto_approve",
    "full_auto",
  ]);
  for (const mode of EXECUTION_SAFETY_MODE_ORDER) {
    const meta = EXECUTION_SAFETY_MODE_META[mode];
    assert.ok(meta.shortLabel.length > 0);
    assert.ok(meta.optionLabel.length > 0);
    assert.ok(meta.description.length > 0);
  }
  assert.match(resolveSafetyModeEngineHint("auto_approve", { preset: "codex", name: "Codex" }), /Keyline 统一安全审查/);
  assert.match(resolveSafetyModeEngineHint("auto_approve", { preset: "claude", name: "Claude Code" }), /Claude default/);
  assert.match(resolveSafetyModeEngineHint("full_auto", { preset: "gemini", name: "Gemini CLI" }), /免确认/);
});

test("resolveEffectiveSafetyMode distinguishes partner default vs active session override", () => {
  assert.deepEqual(resolveEffectiveSafetyMode("approve_high_risk", undefined), {
    defaultMode: "approve_high_risk",
    effectiveMode: "approve_high_risk",
    isOverridden: false,
  });
  assert.deepEqual(resolveEffectiveSafetyMode("approve_high_risk", "auto_approve"), {
    defaultMode: "approve_high_risk",
    effectiveMode: "auto_approve",
    isOverridden: true,
  });
  assert.deepEqual(resolveEffectiveSafetyMode("auto_approve", "auto_approve"), {
    defaultMode: "auto_approve",
    effectiveMode: "auto_approve",
    isOverridden: false,
  });
  assert.equal(DEFAULT_EXECUTION_SAFETY_MODE, "auto_approve");
  assert.equal(normalizeExecutionSafetyMode(undefined), "auto_approve");
  assert.deepEqual(resolveEffectiveSafetyMode(undefined, undefined), {
    defaultMode: "auto_approve",
    effectiveMode: "auto_approve",
    isOverridden: false,
  });
  assert.equal(normalizeExecutionSafetyMode("unknown_value", "workspace_write"), "workspace_write");
});
