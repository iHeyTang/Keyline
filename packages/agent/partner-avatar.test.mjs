import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMonochromePetConfig, monochromePresets } from "@mofli/grove";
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
