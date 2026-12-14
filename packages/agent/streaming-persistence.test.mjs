import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_SECRETARY_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";

test("saveAssistant skips FTS5 writes during streaming deltas and indexes cleanly on final flush", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-stream-persist-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new AgentStore(dir);
  try {
    const started = store.begin({
      requestId: "stream-perf-1",
      text: "测试流式写入性能",
      channelId: DEFAULT_SECRETARY_CHANNEL_ID,
      connection: { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
    }, "测试流式写入性能");

    // Streaming delta updates messages table without writing to workspace_fts
    store.saveAssistant(started.id, started.assistantId, "流式中间片段_alpha_token", { skipFts: true });
    const midSnap = store.snapshot(undefined, DEFAULT_SECRETARY_CHANNEL_ID);
    const midMsg = midSnap.messages.find((m) => m.id === started.assistantId);
    assert.equal(midMsg?.text, "流式中间片段_alpha_token");
    assert.equal(
      store.fts.search({ query: "alpha_token", kind: "message" }).length,
      0,
      "Intermediate streaming save with skipFts: true must not write FTS5",
    );

    // Final flush updates messages table AND indexes into workspace_fts in one transaction
    store.saveAssistant(started.id, started.assistantId, "最终完成答复_omega_result");
    const finalSnap = store.snapshot(undefined, DEFAULT_SECRETARY_CHANNEL_ID);
    const finalMsg = finalSnap.messages.find((m) => m.id === started.assistantId);
    assert.equal(finalMsg?.text, "最终完成答复_omega_result");
    const hits = store.fts.search({ query: "omega_result", kind: "message" });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.entityId, started.assistantId);
  } finally {
    store.close();
  }
});

test("batched readRuns and completedRunCache return identical multi-run snapshots and invalidate cleanly", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-batch-runs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new AgentStore(dir);
  try {
    const runIds = [];
    for (let i = 0; i < 6; i += 1) {
      const started = store.begin({
        requestId: `batch-run-${i}`,
        text: `第 ${i} 轮提问`,
        channelId: DEFAULT_SECRETARY_CHANNEL_ID,
        connection: { provider: "compatible", model: "mock", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
      }, `第 ${i} 轮提问`);
      store.thinkingEnd(started.id, 1, `步骤思考 ${i}`);
      store.toolStart(started.id, `tool-${i}`, "read_file", `读取文件 ${i}`, JSON.stringify({ path: `/tmp/f-${i}.txt` }));
      store.toolEnd(started.id, `tool-${i}`, "read_file", undefined, JSON.stringify({ text: `内容 ${i}` }), {
        status: "completed",
        label: `读取文件 ${i}`,
        input: JSON.stringify({ path: `/tmp/f-${i}.txt` }),
      });
      store.saveAssistant(started.id, started.assistantId, `第 ${i} 轮回答完成`);
      store.finish(started.id, "completed");
      runIds.push(started);
    }

    // First snapshot populates completedRunCache via batched IN (...) queries
    const snap1 = store.snapshot(undefined, DEFAULT_SECRETARY_CHANNEL_ID);
    assert.equal(snap1.runs.length, 6);
    assert.equal(snap1.messages.length, 12);
    for (let i = 0; i < 6; i += 1) {
      assert.equal(snap1.runs[i]?.tools.length, 1);
      assert.equal(snap1.runs[i]?.tools[0]?.label, `读取文件 ${i}`);
      assert.equal(snap1.runs[i]?.thinking?.[0]?.detail, `步骤思考 ${i}`);
    }

    // Second snapshot hits completedRunCache and returns structurally identical results
    const snap2 = store.snapshot(undefined, DEFAULT_SECRETARY_CHANNEL_ID);
    assert.deepEqual(snap2, snap1);

    // Mutating one completed run invalidates its cache entry immediately
    store.saveAssistant(runIds[2].id, runIds[2].assistantId, "第 2 轮已修订");
    const snap3 = store.snapshot(undefined, DEFAULT_SECRETARY_CHANNEL_ID);
    const updatedMsg = snap3.messages.find((m) => m.id === runIds[2].assistantId);
    assert.equal(updatedMsg?.text, "第 2 轮已修订");
    // Unrelated runs remain intact
    assert.equal(snap3.runs[5]?.tools[0]?.label, "读取文件 5");
  } finally {
    store.close();
  }
});
