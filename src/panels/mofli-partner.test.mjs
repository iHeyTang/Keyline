import test from "node:test";
import assert from "node:assert/strict";
import {
  MOFLI_ACCESSORY_GROUPS,
  MOFLI_PRESET_OPTIONS,
  applyMofliColor,
  applyMofliMaterial,
  applyMofliSkin,
  derivePartnerCompanionScene,
  exportMofliStudioJson,
  parseMofliStudioJson,
  randomizePartnerMofli,
  resolvePartnerMofliConfig,
  resolveSceneChoreography,
  sampleMofliStaticFrame,
  toggleMofliAccessory,
} from "./mofli-partner.ts";

test("resolvePartnerMofliConfig picks role-matched presets with rich colors, tactile materials, and deterministic defaults", () => {
  const chief = resolvePartnerMofliConfig({ id: "agent:chief", name: "幕僚长", isSecretary: true });
  const artist = resolvePartnerMofliConfig({ id: "agent:motion", name: "动效导演", description: "纯代码视频动效" });
  const a1 = resolvePartnerMofliConfig({ id: "agent:custom-1", name: "运营专员" });
  const a2 = resolvePartnerMofliConfig({ id: "agent:custom-1", name: "运营专员" });

  assert.equal(chief.version, 1);
  assert.equal(artist.version, 1);
  assert.ok(chief.attachments.some((a) => a.type === "hat"));
  assert.ok(artist.attachments.some((a) => a.type === "beret"));
  assert.notEqual(chief.skin.colors.body, "#20231f");
  assert.ok(chief.skin.variants?.material && chief.skin.variants.material !== "matte");
  assert.notEqual(artist.skin.colors.body, "#20231f");
  assert.ok(artist.skin.variants?.material && artist.skin.variants.material !== "matte");
  assert.notEqual(a1.skin.colors.body, "#20231f");
  assert.ok(a1.skin.variants?.material && a1.skin.variants.material !== "matte");
  assert.deepEqual(a1, a2);

  // Static snapshot samples cleanly and caches
  const frame1 = sampleMofliStaticFrame(chief);
  const frame2 = sampleMofliStaticFrame(chief);
  assert.strictEqual(frame1, frame2);
  assert.ok(frame1.shapes.length > 0);
});

test("Mofli customizer mutators swap exclusive accessory slots cleanly and round-trip Studio JSON", () => {
  let cfg = MOFLI_PRESET_OPTIONS[0].config;
  cfg = applyMofliSkin(cfg, "mofli-bean");
  assert.equal(cfg.skin.id, "mofli-bean");

  cfg = applyMofliColor(cfg, "#f1efe9");
  assert.equal(cfg.skin.colors.body, "#f1efe9");
  assert.equal(cfg.skin.colors.paper, "#1a1b1f");

  cfg = applyMofliMaterial(cfg, "fluffy");
  assert.equal(cfg.skin.variants?.material, "fluffy");

  // Swapping head.crown replaces hat with crown without mount conflict
  cfg = toggleMofliAccessory(cfg, "crown");
  assert.ok(cfg.attachments.some((a) => a.type === "crown"));
  assert.ok(!cfg.attachments.some((a) => a.type === "hat"));

  // Toggling crown again removes it
  cfg = toggleMofliAccessory(cfg, "crown");
  assert.ok(!cfg.attachments.some((a) => a.type === "crown"));

  const json = exportMofliStudioJson(cfg);
  const parsed = parseMofliStudioJson(json);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.config.skin.colors, cfg.skin.colors);
  }

  const bad = parseMofliStudioJson("{bad json");
  assert.equal(bad.ok, false);

  const randomized = randomizePartnerMofli(cfg, 42);
  assert.equal(randomized.version, 1);
  assert.notEqual(randomized.skin.colors.body, cfg.skin.colors.body);
  assert.notEqual(randomized.skin.variants?.material, cfg.skin.variants?.material);
  assert.ok(randomized.skin.variants?.material);
  assert.ok(MOFLI_ACCESSORY_GROUPS.length === 8);
});

test("derivePartnerCompanionScene maps live AI states to Mofli choreography scenes", () => {
  assert.equal(derivePartnerCompanionScene({ pendingApprovalCount: 1 }), "waiting");
  assert.equal(derivePartnerCompanionScene({ sending: true }), "loading");
  assert.equal(derivePartnerCompanionScene({ composerHasText: true }), "typing");
  assert.equal(derivePartnerCompanionScene({ justCompleted: true }), "completed");
  assert.equal(derivePartnerCompanionScene({}), "idle");

  const runningThink = {
    id: "r1",
    channelId: "c1",
    agentId: "a1",
    status: "running",
    phase: "thinking",
    createdAt: 1,
    updatedAt: 2,
    messages: [],
    tools: [],
    artifacts: [],
  };
  assert.equal(derivePartnerCompanionScene({ run: runningThink }), "thinking");

  const runningTool = {
    ...runningThink,
    phase: "tool",
    tools: [{ id: "t1", name: "bash", status: "running" }],
  };
  assert.equal(derivePartnerCompanionScene({ run: runningTool }), "tooling");

  assert.equal(
    derivePartnerCompanionScene({ run: runningThink, hasVisibleReply: true }),
    "responding",
  );
  assert.equal(
    derivePartnerCompanionScene({ run: { ...runningThink, status: "failed" } }),
    "failed",
  );
  assert.equal(
    derivePartnerCompanionScene({ run: { ...runningThink, status: "stopped" } }),
    "interrupted",
  );

  for (const scene of ["idle", "loading", "typing", "thinking", "tooling", "responding", "waiting", "completed", "failed", "interrupted"]) {
    const step = resolveSceneChoreography(scene);
    assert.ok(step.stateIndex >= 0);
  }
  assert.equal(resolveSceneChoreography("waiting").activity, "waiting");
  assert.equal(resolveSceneChoreography("completed").activity, "success");
  assert.notEqual(resolveSceneChoreography("thinking").stateIndex, resolveSceneChoreography("idle").stateIndex);
  assert.notEqual(resolveSceneChoreography("waiting").stateIndex, resolveSceneChoreography("idle").stateIndex);
  assert.notEqual(resolveSceneChoreography("failed").stateIndex, resolveSceneChoreography("idle").stateIndex);
});
