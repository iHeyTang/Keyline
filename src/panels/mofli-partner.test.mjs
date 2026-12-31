import test from "node:test";
import assert from "node:assert/strict";
import {
  MOFLI_ACCESSORY_GROUPS,
  MOFLI_PRESET_OPTIONS,
  applyMofliColor,
  applyMofliEyes,
  applyMofliHands,
  applyMofliMaterial,
  applyMofliSkin,
  derivePartnerCompanionScene,
  exportMofliStudioJson,
  isInkBody,
  parseMofliStudioJson,
  randomizePartnerMofli,
  resolvePartnerMofliConfig,
  resolveSceneChoreography,
  sampleMofliStaticFrame,
  selectPrimaryPartner,
  toggleMofliAccessory,
} from "./mofli-partner.ts";
import { resolvePropStateForScene } from "./mofli-live.ts";

test("selectPrimaryPartner prefers active secretary, then active partner, then fallback", () => {
  const archivedChief = { id: "a0", name: "旧总管", isSecretary: true, archived: true };
  const activeHelper = { id: "a1", name: "搭子" };
  const activeChief = { id: "a2", name: "幕僚长", isSecretary: true };

  assert.equal(selectPrimaryPartner([]), null);
  assert.equal(selectPrimaryPartner([archivedChief, activeHelper, activeChief])?.id, "a2");
  assert.equal(selectPrimaryPartner([archivedChief, activeHelper])?.id, "a1");
  assert.equal(selectPrimaryPartner([archivedChief])?.id, "a0");
});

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
  // Works on both Mofli 0.6 declarative silhouette presets (cloud-boba with star-halo) and classic presets (gentleman with hat)
  let cfg = MOFLI_PRESET_OPTIONS[0].config;
  cfg = applyMofliSkin(cfg, "mofli-bean");
  assert.equal(cfg.skin.id, "mofli-bean");
  // Switching skin preserves paws variant from cloud-boba
  assert.equal(cfg.skin.variants?.hands, "paws");

  cfg = applyMofliColor(cfg, "#f1efe9");
  assert.equal(cfg.skin.colors.body, "#f1efe9");
  assert.equal(cfg.skin.colors.paper, "#1a1b1f");

  cfg = applyMofliMaterial(cfg, "fluffy");
  assert.equal(cfg.skin.variants?.material, "fluffy");

  // Swapping head.crown replaces declarative star-halo with crown without mount conflict
  cfg = toggleMofliAccessory(cfg, "crown");
  assert.ok(cfg.attachments.some((a) => a.type === "crown"));
  assert.ok(!cfg.attachments.some((a) => a.type === "star-halo"));

  // Toggling crown again removes it
  cfg = toggleMofliAccessory(cfg, "crown");
  assert.ok(!cfg.attachments.some((a) => a.type === "crown"));

  // Equipping a custom eye pack and then switching back to native eyes clears face.eyes cleanly
  cfg = toggleMofliAccessory(cfg, "eyes-sparkle");
  assert.ok(cfg.attachments.some((a) => a.type === "eyes-sparkle"));
  cfg = applyMofliEyes(cfg, "socket");
  assert.equal(cfg.skin.variants?.eyes, "socket");
  assert.ok(!cfg.attachments.some((a) => a.type === "eyes-sparkle"));

  // Disabling hands and then equipping an interactive desk prop auto-enables paws
  cfg = applyMofliHands(cfg, "none");
  assert.equal(cfg.skin.variants?.hands, "none");
  cfg = toggleMofliAccessory(cfg, "desk-laptop");
  assert.equal(cfg.skin.variants?.hands, "paws");
  assert.ok(cfg.attachments.some((a) => a.type === "desk-laptop"));
  assert.ok(!cfg.attachments.some((a) => a.type === "prop-boba"));

  const json = exportMofliStudioJson(cfg);
  const parsed = parseMofliStudioJson(json);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.config.skin.colors, cfg.skin.colors);
  }

  // Round-trip a Mofli 0.6 pure-JSON CreatureBundle with inline custom declarative attachment
  const bundleJson = JSON.stringify({
    version: 1,
    config: {
      ...cfg,
      attachments: [
        { id: "keyline-badge", type: "keyline-badge", version: 1, color: "#3b93f0" },
      ],
    },
    attachments: [
      {
        version: 1,
        id: "keyline-badge",
        name: "Keyline Badge",
        mount: "head.forehead",
        slot: "head.overlay",
        defaultColor: "#3b93f0",
        scene: {
          version: 1,
          nodes: [
            {
              id: "dot",
              geometry: { kind: "ellipse", cx: 0, cy: 0, rx: 0.08, ry: 0.08 },
              attrs: { fill: "accent" },
            },
          ],
        },
      },
    ],
  });
  const parsedBundle = parseMofliStudioJson(bundleJson);
  assert.equal(parsedBundle.ok, true);
  if (parsedBundle.ok) {
    assert.equal(parsedBundle.config.customAttachments?.length, 1);
    assert.equal(parsedBundle.config.attachments[0]?.color, "#3b93f0");
    const bundleFrame = sampleMofliStaticFrame(parsedBundle.config);
    assert.ok(bundleFrame.shapes.some((s) => s.id.includes("keyline-badge")));
    const reexported = JSON.parse(exportMofliStudioJson(parsedBundle.config));
    assert.equal(reexported.version, 1);
    assert.ok(reexported.config && Array.isArray(reexported.attachments));
  }

  const bad = parseMofliStudioJson("{bad json");
  assert.equal(bad.ok, false);

  const randomized = randomizePartnerMofli(cfg, 42);
  assert.equal(randomized.version, 1);
  assert.notEqual(randomized.skin.colors.body, cfg.skin.colors.body);
  assert.notEqual(randomized.skin.variants?.material, cfg.skin.variants?.material);
  assert.ok(randomized.skin.variants?.material);

  // All 24 Grove 0.6 presets sample cleanly and all 11 accessory mount groups are exposed
  assert.equal(MOFLI_PRESET_OPTIONS.length, 24);
  for (const preset of MOFLI_PRESET_OPTIONS) {
    const frame = sampleMofliStaticFrame(preset.config);
    assert.ok(frame.shapes.length > 0, `expected shapes for preset ${preset.id}`);
  }
  assert.equal(MOFLI_ACCESSORY_GROUPS.length, 11);
  assert.ok(MOFLI_ACCESSORY_GROUPS.some((g) => g.mount === "face.eyes" && g.items.length === 6));
  assert.ok(MOFLI_ACCESSORY_GROUPS.some((g) => g.mount === "body.pattern" && g.items.length === 5));
  assert.ok(MOFLI_ACCESSORY_GROUPS.some((g) => g.mount === "character.prop" && g.items.length === 13));

  // Interactive prop state mapping matches Keyline scenes cleanly
  const laptopStates = [{ id: "slow", label: "Steady Typing" }, { id: "rapid", label: "Rapid Burst" }];
  assert.equal(resolvePropStateForScene(laptopStates, "thinking"), "slow");
  assert.equal(resolvePropStateForScene(laptopStates, "tooling"), "rapid");
  assert.equal(resolvePropStateForScene(laptopStates, "idle"), null);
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

test("only ink and similarly dark custom partners need a contrast edge", () => {
  assert.equal(isInkBody("#20231f"), true);
  assert.equal(isInkBody("#181A24"), true);
  assert.equal(isInkBody("#8956ff"), false);
  assert.equal(isInkBody("#f9f9f6"), false);
});
