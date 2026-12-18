import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { characterPresets, createCharacterPetConfig } from "@mofli/grove";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

test("partner avatar persists Mofli PetConfig, preserves it on partial update, and supports reset", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-mofli-avatar-"));
  try {
    const store = new AgentStore(dir);
    const artistPreset = characterPresets.find((p) => p.id === "artist") ?? characterPresets[0];
    const artistConfig = createCharacterPetConfig(artistPreset);

    const created = store.workspace.upsertAgent({
      name: "动效导演",
      description: "代码动效视频制作",
      avatar: { icon: "sparkles", mofli: artistConfig },
    });
    assert.deepEqual(created.avatar.mofli, artistConfig);

    // Updating unrelated fields without passing avatar must preserve Mofli config
    const updated = store.workspace.upsertAgent({
      id: created.id,
      name: "动效导演 Pro",
      description: "升级版",
    });
    assert.deepEqual(updated.avatar.mofli, artistConfig);

    // Passing mofli: null resets back to default (no persisted mofli override)
    const reset = store.workspace.upsertAgent({
      id: created.id,
      name: "动效导演 Pro",
      avatar: { icon: "sparkles", mofli: null },
    });
    assert.equal(reset.avatar.mofli, undefined);

    // Mofli 0.6 features: attachment color, skin.surface gradient/params, stroke markings, and CreatureBundle customAttachments persist intact
    const v06Config = {
      ...artistConfig,
      skin: {
        ...artistConfig.skin,
        variants: { ...(artistConfig.skin.variants ?? {}), hands: "paws" },
        surface: {
          gradient: {
            kind: "linear",
            angle: 90,
            stops: [
              { offset: 0, color: "#7cb8f7" },
              { offset: 1, color: "#a78bfa" },
            ],
          },
          params: { detail: 1.2, fluff: 1.1, sheen: 0.9, outlineWidth: 1.5, outlineColor: "#1f2937" },
        },
        markings: [
          {
            id: "stripe-1",
            slot: "body.surface",
            color: "#ffffff",
            opacity: 0.85,
            mode: "stroke",
            width: 0.08,
            points: [{ x: -0.2, y: 0.1 }, { x: 0.2, y: 0.1 }],
          },
        ],
      },
      attachments: [
        ...artistConfig.attachments,
        { id: "eyes-sparkle", type: "eyes-sparkle", version: 1, color: "#6ca6ff" },
      ],
      customAttachments: [
        { version: 1, id: "custom-pin", name: "Pin", mount: "head.forehead", slot: "head.overlay", scene: { version: 1, nodes: [] } },
      ],
    };
    const upgraded = store.workspace.upsertAgent({
      id: created.id,
      name: "动效导演 Pro",
      avatar: { icon: "sparkles", mofli: v06Config },
    });
    assert.deepEqual(upgraded.avatar.mofli, v06Config);

    // Invalid attachment color is rejected clearly
    assert.throws(() => {
      store.workspace.upsertAgent({
        id: created.id,
        name: "动效导演 Pro",
        avatar: {
          icon: "sparkles",
          mofli: {
            ...artistConfig,
            attachments: [{ id: "eyes-sparkle", type: "eyes-sparkle", version: 1, color: "not-hex" }],
          },
        },
      });
    }, /Mofli/);

    // Invalid mofli config is rejected clearly
    assert.throws(() => {
      store.workspace.upsertAgent({
        id: created.id,
        name: "动效导演 Pro",
        avatar: {
          icon: "sparkles",
          mofli: { version: 2 },
        },
      });
    }, /Mofli/);

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("channel_workspace_bundle exposes liveRuns for both foreground chat and background task runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-live-runs-"));
  try {
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({}), () => {});
    const initial = engine.handle("channel_workspace_bundle", {});
    assert.ok(Array.isArray(initial.liveRuns));
    assert.equal(initial.liveRuns.length, 0);

    // Simulate active foreground chat run & background task run
    engine.foregroundRuns.set("ch-direct-1", {
      id: "run-chat-1",
      assistantId: "msg-1",
      channelId: "ch-direct-1",
      agentId: "agent-motion",
      phase: "thinking",
      startedAt: 1700000000000,
      stopRequested: false,
    });
    engine.backgroundRuns.set("run-task-1", {
      id: "run-task-1",
      assistantId: "msg-2",
      channelId: "ch-sec",
      agentId: "agent-chief",
      phase: "tool",
      startedAt: 1700000005000,
      stopRequested: false,
      backgroundTaskId: "task-42",
    });

    const liveBundle = engine.handle("channel_workspace_bundle", {});
    assert.equal(liveBundle.liveRuns.length, 2);
    assert.deepEqual(
      liveBundle.liveRuns.find((r) => r.id === "run-chat-1"),
      {
        id: "run-chat-1",
        channelId: "ch-direct-1",
        agentId: "agent-motion",
        phase: "thinking",
        kind: "chat",
        startedAt: 1700000000000,
      },
    );
    assert.deepEqual(
      liveBundle.liveRuns.find((r) => r.id === "run-task-1"),
      {
        id: "run-task-1",
        channelId: "ch-sec",
        agentId: "agent-chief",
        phase: "tool",
        kind: "task",
        backgroundTaskId: "task-42",
        startedAt: 1700000005000,
      },
    );

    engine.close();
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
