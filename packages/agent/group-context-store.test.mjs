import assert from "node:assert/strict";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { groupRotationReason, groupUsageReporter } from "./group-context.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function setup(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-group-history-");
  let store = new AgentStore(dir);
  onCleanup(() => store.close());
  const provider = store.workspace.upsertProvider({
    id: "rt:group", name: "Group", preset: "codex", kind: "cli_process", command: process.execPath, available: true,
  });
  let index = 0;
  const turn = (text, { relay = false, tokens = 70_000, status = "completed", sent = true, reset = false } = {}) => {
    const run = store.begin({
      requestId: "ext:test-" + ++index, text,
      externalOrigin: { platform: "feishu", sourceKind: "group", externalChatId: "group", senderName: "林" },
    }, text);
    const { channelId, agentId } = run;
    const candidate = store.workspace.getActiveSession(channelId, agentId);
    const { attempt, summary } = store.prepareGroupContext({
      runId: run.id, channelId, agentId, candidate, scope: "scope-a", canResume: Boolean(candidate),
      cwd: dir, providerId: provider.id, relay, deferRotation: () => false,
    });
    const reply = "答复 " + index;
    store.saveAssistant(run.id, run.assistantId, reply);
    const session = attempt.resumeSessionId ?? "session-" + index;
    attempt.externalSessionId = session;
    store.setRunExternalSession(run.id, session);
    groupUsageReporter(attempt)({ inputTokens: tokens });
    // A reattached broker receives the same serializable metadata, never the excerpt.
    const checkpoint = JSON.stringify(attempt);
    assert.ok(!checkpoint.includes("本群历史节选"));
    if (reset) store.workspace.resetChannelSessions(channelId, agentId);
    store.finish(run.id, status, undefined, JSON.parse(checkpoint));
    if (sent) store.markGroupReplySent(run.id, channelId, agentId, reply);
    return { ...run, session, summary };
  };
  return {
    turn, get store() { return store; },
    reopen() { store.close(); store = new AgentStore(dir); },
  };
}

test("reset during a switch wins over a late successful completion", t => {
  const f = setup(t);
  f.turn("旧目标");
  f.turn("确认一次");
  f.turn("确认二次");
  const late = f.turn("执行", { reset: true });
  assert.match(late.summary, /旧目标/);
  assert.equal(f.store.workspace.getActiveSession(late.channelId, late.agentId), undefined);
  assert.equal(f.turn("从头开始").session, "session-5");
  f.turn("准备一");
  f.turn("准备二");
  assert.doesNotMatch(f.turn("检查").summary, /旧目标|确认一次|确认二次/);
});

test("an unmarked legacy or failed desktop session cannot be replayed under group trust", t => {
  const f = setup(t);
  const initial = f.turn("群里上一轮");
  f.store.db.prepare("DELETE FROM events WHERE kind = 'group_context' AND run_id = ?").run(initial.id);
  assert.equal(f.turn("新群聊").session, "session-2");
  const desktop = f.store.begin({ requestId: "desktop", text: "桌面私有问题" }, "桌面私有问题");
  f.store.setRunExternalSession(desktop.id, "session-2");
  f.store.finish(desktop.id, "failed");
  const next = f.turn("再来一次");
  assert.equal(next.session, "session-3");
  assert.equal(next.summary, undefined);
});

test("interrupted group input is not replayed as a desktop owner message on restart", t => {
  const { store } = setup(t);
  const run = store.begin({
    requestId: "ext:interrupted", text: "群聊操作",
    externalOrigin: { platform: "feishu", sourceKind: "group", externalChatId: "group" },
  }, "群聊操作");
  const checkpoint = store.capturePlannedRestartCheckpoint({ autoResume: true, reason: "manual_restart" });
  assert.ok(checkpoint.items.every(item => !item.runIds.includes(run.id)));
  assert.equal(checkpoint.resumeBriefByRunId?.[run.id], undefined);
  store.finish(run.id, "interrupted");
});

test("only recent occupancy determines pressure and invalid telemetry cannot replace a usable reading", () => {
  const state = { turns: 2 };
  const report = groupUsageReporter(state);
  report({ inputTokens: 64_000 });
  assert.equal(groupRotationReason(state), undefined);
  state.turns++;
  assert.equal(groupRotationReason(state), "input");
  report({ inputTokens: 12_999, windowTokens: 20_000 });
  assert.equal(groupRotationReason(state), undefined);
  report({ inputTokens: 13_000, windowTokens: 20_000 });
  report({ inputTokens: NaN, windowTokens: 1 });
  assert.equal(groupRotationReason(state), "window");
  state.turns = 25;
  report({ inputTokens: 100 });
  assert.equal(groupRotationReason(state), undefined);
});

test("reopen preserves counters but revoked turns, relay text, failed runs and unsent answers stay excluded", t => {
  const f = setup(t);
  const old = f.turn("已撤回的旧目标");
  f.turn("伙伴内部交接", { relay: true });
  f.turn("错误轮次", { status: "failed" });
  f.turn("群友可见的问题", { sent: false });
  f.store.excludeFromHistory(old.id);
  f.reopen();
  const fresh = f.turn("恢复后请继续");
  assert.equal(fresh.session, "session-5");
  assert.match(fresh.summary, /群友可见的问题/);
  assert.doesNotMatch(fresh.summary, /撤回|内部交接|错误轮次|答复 [1-4]|恢复后请继续/);
  const records = f.store.db.prepare("SELECT payload FROM events WHERE kind = 'group_context'").all();
  assert.equal(records.length, 4);
  assert.ok(records.every(r => !/本群历史节选|群友|回复|撤回/.test(r.payload)));
});

test("unsafe history does not force a contextless rotation, and a restart or rewind retires the anchor", t => {
  const f = setup(t);
  for (let i = 0; i < 3; i++) f.turn("password=synthetic-test-secret");
  const next = f.turn("新目标");
  assert.equal(next.session, "session-1");
  assert.equal(next.summary, undefined);
  const rotated = f.turn("轮换");
  assert.match(rotated.summary, /新目标/);
  assert.doesNotMatch(rotated.summary, /synthetic-test-secret/);
  f.store.restart(rotated.channelId);
  assert.equal(f.turn("重开后的第一轮").session, "session-6");
  const outdated = f.turn("作废内容");
  f.store.rewindChannelFromRun(outdated.channelId, outdated.id);
  assert.equal(f.turn("修订目标").session, "session-8");
  f.turn("继续讨论");
  f.turn("确认");
  const last = f.turn("检查");
  assert.match(last.summary, /修订目标/);
  assert.doesNotMatch(last.summary, /新目标|重开后的第一轮|作废内容/);
});

test("after more than thirty messages the original objective survives without resurrecting stale middle turns", t => {
  const f = setup(t);
  f.turn("首轮目标是核实三个区域的定价");
  f.turn("已过期的中间讨论");
  for (let i = 0; i < 34; i++) f.turn("继续讨论第 " + i + " 项");
  const last = f.turn("检查滚动摘要");
  assert.match(last.summary, /首轮目标是核实三个区域的定价/);
  assert.match(last.summary, /继续讨论第 33 项/);
  assert.doesNotMatch(last.summary, /已过期的中间讨论/);
  assert.ok(Buffer.byteLength(last.summary) <= 6000);
});
