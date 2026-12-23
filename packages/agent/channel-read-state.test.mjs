import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";
import { remoteWorkspaceArgs } from "./remote-workspace.ts";

test("direct channel tracks lastReplyAt on partner completion and syncs lastViewedAt cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "kl-channel-read-"));
  const store = new AgentStore(dir);
  try {
    seedTestTeam(store.workspace);
    const channelId = store.workspace.listChannels()[0].id;

    // Fresh channel has no unread reply yet
    const initial = store.workspace.getChannel(channelId);
    assert.equal(initial.lastReplyAt, undefined);
    assert.equal(initial.lastViewedAt, undefined);

    // User sends a message; while running, lastReplyAt is not bumped yet
    const t1 = store.begin({ requestId: "req-read-1", text: "帮我看看进度", attachments: [], channelId }, "帮我看看进度");
    const whileRunning = store.workspace.getChannel(channelId);
    assert.equal(whileRunning.lastReplyAt, undefined);

    // Partner finishes replying -> lastReplyAt is recorded (> lastViewedAt => unread)
    store.saveAssistant(t1.id, t1.assistantId, "进展顺利，已整理完毕。");
    store.finish(t1.id, "completed");
    const afterReply = store.workspace.getChannel(channelId);
    assert.ok(typeof afterReply.lastReplyAt === "number" && afterReply.lastReplyAt > 0);
    assert.equal(afterReply.lastViewedAt, undefined);

    // Marking viewed up to lastReplyAt clears unread state and never regresses on older timestamps
    const viewed = store.workspace.markChannelViewed(channelId, afterReply.lastReplyAt);
    assert.equal(viewed?.lastViewedAt, afterReply.lastReplyAt);
    const olderAttempt = store.workspace.markChannelViewed(channelId, afterReply.lastReplyAt - 5_000);
    assert.equal(olderAttempt?.lastViewedAt, afterReply.lastReplyAt);

    // Stopped turns do not create phantom unread alerts
    const t2 = store.begin({ requestId: "req-read-2", text: "算了不用查", attachments: [], channelId }, "算了不用查");
    store.finish(t2.id, "stopped");
    const afterStopped = store.workspace.getChannel(channelId);
    assert.equal(afterStopped.lastReplyAt, afterReply.lastReplyAt);

    // Remote workspace RPC allowlist accepts channel_mark_viewed with channelId + upTo only
    assert.deepEqual(
      remoteWorkspaceArgs("channel_mark_viewed", { channelId, upTo: 12345, ignored: "nope" }),
      { channelId, upTo: 12345 },
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
