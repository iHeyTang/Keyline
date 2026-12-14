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
