import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

test("AgentStore.rewindChannelFromRun hides rewound turns from display and LLM history while preserving earlier turns and FK integrity", () => {
  const dir = mkdtempSync(join(tmpdir(), "kl-rewind-test-"));
  const store = new AgentStore(dir);
  try {
    seedTestTeam(store.workspace);
    const channelId = store.workspace.listChannels()[0].id;
    const t1 = store.begin({ requestId: "req-1", text: "第一轮需求", attachments: [], channelId }, "第一轮需求");
    store.finish(t1.id, "completed");

    const t2 = store.begin({ requestId: "req-2", text: "第二轮说错前提了", attachments: [], channelId }, "第二轮说错前提了");
    store.finish(t2.id, "completed");

    const t3 = store.begin({ requestId: "req-3", text: "第三轮继续跑偏", attachments: [], channelId }, "第三轮继续跑偏");
    store.finish(t3.id, "completed");

    const beforeSnap = store.snapshot(undefined, channelId);
    assert.equal(beforeSnap.runs.length, 3);

    const rewound = store.rewindChannelFromRun(channelId, t2.id);
    assert.equal(rewound.rewoundCount, 2);
    assert.deepEqual(rewound.rewoundRunIds, [t2.id, t3.id]);
    assert.equal(rewound.originalText, "第二轮说错前提了");

    const afterSnap = store.snapshot(undefined, channelId);
    assert.equal(afterSnap.runs.length, 1);
    assert.equal(afterSnap.runs[0]?.id, t1.id);

    // Start a fresh turn 4 and verify history only sees turn 1, NOT rewound turns 2 & 3
    const t4 = store.begin({ requestId: "req-4", text: "第二轮修正后的需求", attachments: [], channelId }, "第二轮修正后的需求");
    const hist = store.history(t4.id, 10);
    assert.equal(hist.length, 1);
    assert.equal(hist[0]?.id, t1.id);
    assert.equal(hist[0]?.userText, "第一轮需求");

    // Cannot rewind while turn 4 is still running
    assert.throws(() => store.rewindChannelFromRun(channelId, t1.id), /等待当前回复结束/);
    store.finish(t4.id, "completed");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
