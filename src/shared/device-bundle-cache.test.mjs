import assert from "node:assert/strict";
import test from "node:test";
import {
  clearDeviceBundleCache,
  listCachedDeviceBundles,
  readDeviceBundleCache,
  removeDeviceBundleCache,
  tagMatterWithDevice,
  writeDeviceBundleCache,
} from "./device-bundle-cache.ts";

function withMockStorage(fn) {
  const store = new Map();
  const prevWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
  };
  try {
    return fn(store);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
}

test("device-bundle-cache stores per-user read-only snapshots, trims oversized text, isolates accounts, and clears on logout", () => {
  withMockStorage(() => {
    const longText = "x".repeat(900);
    const saved = writeDeviceBundleCache("user_a", "mac_1", "家里 Mac", {
      activeOrgId: "org_1",
      matters: [
        {
          task: { id: "t1", title: "旧任务", text: longText, status: "completed", createdAt: 10, updatedAt: 20 },
          ownerAgentId: "ag1",
          collaboratorIds: [],
          matterPhase: "completed",
          disposition: "closed",
        },
        {
          task: { id: "t2", title: "新任务", text: "short", status: "running", createdAt: 30, updatedAt: 50 },
          ownerAgentId: "ag1",
          collaboratorIds: [],
          matterPhase: "running",
          disposition: "in_progress",
        },
      ],
    }, 1_700_000_000_000);

    assert.equal(saved?.deviceId, "mac_1");
    assert.equal(saved?.cachedAt, 1_700_000_000_000);
    const read = readDeviceBundleCache("user_a", "mac_1");
    assert.equal(read?.matters?.length, 2);
    assert.equal(read?.matters?.[0]?.task.id, "t2", "matters are stored newest first");
    assert.ok((read?.matters?.[1]?.task.text.length ?? 0) <= 601, "long task text is capped cleanly");
    assert.equal(readDeviceBundleCache("user_b", "mac_1"), null, "other users never read user_a cache");

    writeDeviceBundleCache("user_a", "pc_2", "公司电脑", { activeOrgId: "org_2", matters: [] }, 1_700_000_001_000);
    assert.deepEqual(Object.keys(listCachedDeviceBundles("user_a")).sort(), ["mac_1", "pc_2"]);

    removeDeviceBundleCache("user_a", "mac_1");
    assert.equal(readDeviceBundleCache("user_a", "mac_1"), null);
    assert.ok(readDeviceBundleCache("user_a", "pc_2"));

    clearDeviceBundleCache("user_a");
    assert.deepEqual(listCachedDeviceBundles("user_a"), {});
  });
});

test("tagMatterWithDevice attaches source device and offline cache metadata cleanly", () => {
  const tagged = tagMatterWithDevice(
    { task: { id: "t1", title: "Task", text: "", status: "completed", createdAt: 1, updatedAt: 2 } },
    { deviceId: "office", deviceName: "公司电脑", offline: true, cachedAt: 999 },
  );
  assert.equal(tagged.sourceDeviceId, "office");
  assert.equal(tagged.sourceDeviceName, "公司电脑");
  assert.equal(tagged.sourceDeviceOffline, true);
  assert.equal(tagged.sourceCachedAt, 999);
});
