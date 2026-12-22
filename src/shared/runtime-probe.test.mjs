import assert from "node:assert/strict";
import test from "node:test";
import { probeRuntimeProvider, runtimePathConfig } from "./runtime-probe.ts";

test("path verification reads the matching provider from the runtime_probe envelope", async () => {
  const saved = { id: "rt:codex", available: true, detectedVersion: "codex 1.0" };
  const result = await probeRuntimeProvider(async (method, args) => {
    assert.equal(method, "runtime_probe");
    assert.deepEqual(args, { providerId: saved.id });
    return [
      { provider: { id: "other", available: false }, probe: { available: false } },
      { provider: saved, probe: { available: true } },
    ];
  }, saved.id);
  assert.equal(result, saved);
  assert.equal(await probeRuntimeProvider(async () => [{ provider: saved }], "missing"), undefined);
});

test("a manually picked CLI is pinned until reset, without changing unrelated settings", () => {
  const original = { config: { slotLabel: "Work", args: ["run"] } };
  const config = runtimePathConfig(original, "C:\\My Tools\\codex.cmd", "codex");
  assert.deepEqual(config, { ...original.config, manualCommand: true });
  assert.equal(original.config.manualCommand, undefined);
  assert.deepEqual(runtimePathConfig({ config }, "codex", "codex"), original.config);
  assert.equal(config.manualCommand, true);
});
