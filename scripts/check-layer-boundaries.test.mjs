import assert from "node:assert/strict";
import test from "node:test";
import {
  checkArchitectureInvariants,
  classifyFileLayer,
  evaluateReleaseTier,
} from "./check-layer-boundaries.mjs";

test("check-layer-boundaries classifies L1/L2/L3 files and evaluates release tiers", () => {
  assert.equal(classifyFileLayer("src/panels/Launcher.tsx"), "L3_UI");
  assert.equal(classifyFileLayer("packages/ui/capsule.css"), "L3_UI");
  assert.equal(classifyFileLayer("packages/agent/engine.ts"), "L2_RUNTIME");
  assert.equal(classifyFileLayer("src-tauri/src/ota.rs"), "L1_NATIVE");
  assert.equal(classifyFileLayer("installer/macos/Package.swift"), "L1_NATIVE");
  assert.equal(classifyFileLayer("README.md"), "OTHER");

  assert.equal(
    evaluateReleaseTier(["src/panels/Launcher.tsx", "packages/ui/tokens.css"]).tier,
    "ota-ui-only",
  );
  assert.equal(
    evaluateReleaseTier(["src/panels/Launcher.tsx", "packages/agent/engine.ts"]).tier,
    "ota-runtime-paired",
  );
  assert.equal(
    evaluateReleaseTier(["src/panels/Launcher.tsx", "src-tauri/src/launcher.rs"]).tier,
    "native-release-required",
  );
});

test("current repository passes all L1/L2/L3 architecture boundary invariants", () => {
  assert.deepEqual(checkArchitectureInvariants(), []);
});
