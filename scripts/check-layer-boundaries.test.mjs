import assert from "node:assert/strict";
import test from "node:test";
import {
  checkArchitectureInvariants,
  classifyFileLayer,
  evaluateReleasePlan,
  evaluateReleaseTier,
  formatReleasePlan,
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
  assert.equal(
    evaluateReleaseTier(["scripts/prepare-runtime.mjs"], { embeddedNodeChanged: true }).tier,
    "native-release-required",
  );
  assert.equal(
    evaluateReleaseTier(["scripts/prepare-runtime.mjs"], { embeddedNodeChanged: false }).tier,
    "none",
  );
});

test("evaluateReleasePlan & formatReleasePlan produce actionable verdicts and commands", () => {
  const uiPlan = evaluateReleasePlan(["src/panels/Launcher.tsx"], { baseRef: "v0.4.6" });
  assert.equal(uiPlan.tier, "ota-ui-only");
  assert.match(formatReleasePlan(uiPlan, { baseRef: "v0.4.6" }), /--ui-only --publish --version 0\.4\.7/);

  const rtPlan = evaluateReleasePlan(["packages/agent/engine.ts"], { baseRef: "v0.4.6" });
  assert.equal(rtPlan.tier, "ota-runtime-paired");
  assert.match(formatReleasePlan(rtPlan, { baseRef: "v0.4.6" }), /npm run release:ota -- --publish --version 0\.4\.7/);

  const nativePlan = evaluateReleasePlan(["src-tauri/src/ota.rs", "src/app/main.tsx"]);
  assert.equal(nativePlan.tier, "native-release-required");
  const text = formatReleasePlan(nativePlan, { baseRef: "v0.4.5" });
  assert.match(text, /必须走桌面端原生发版/);
  assert.match(text, /src-tauri\/src\/ota\.rs/);
});

test("current repository passes all L1/L2/L3 architecture boundary invariants", () => {
  assert.deepEqual(checkArchitectureInvariants(), []);
});
