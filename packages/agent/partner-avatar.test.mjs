import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMonochromePetConfig, monochromePresets } from "@mofli/grove";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

test("partner avatar persists Mofli PetConfig, preserves it on partial update, and supports reset", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-mofli-avatar-"));
  try {
    const store = new AgentStore(dir);
    const artistConfig = createMonochromePetConfig(monochromePresets[2]);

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
