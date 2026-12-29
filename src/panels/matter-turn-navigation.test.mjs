import assert from "node:assert/strict";
import test from "node:test";
import { extractMatterQueueDockState } from "../shared/matter-queue-dock.ts";
import { buildMatterThreadModel } from "../shared/matter-thread-order.ts";
import { buildMatterThreadReceipts } from "../shared/matter-thread-receipts.ts";
import { prepareMatterTurns } from "./matter-turn-navigation.ts";

const prompt = (id, at, body, metadata) => ({
  id, at, body, metadata, kind: "mail", subKind: "boss_instruction", title: "补充要求",
});
const reply = (taskId, at, body) => ({
  id: `reply:${taskId}`, taskId, at, body, kind: "followup", subKind: "followup_completed",
});
function prepare(timeline, taskOverride = {}) {
  const task = {
    id: "root", text: "写一份周报", createdAt: 1, updatedAt: 2, status: "completed",
    result: { text: "周报初稿" }, ...taskOverride,
  };
  const { visibleTimeline } = extractMatterQueueDockState({ timeline });
  const { entries } = buildMatterThreadModel({ matter: { task }, timeline: visibleTimeline });
  return prepareMatterTurns(
    task, entries, { rootTaskId: task.id, timeline: visibleTimeline },
    new Map([["in", { name: "项目资料.pdf" }]]), new Map([["out", { name: "周报.docx" }]]),
  );
}

test("task navigation follows the rendered user bubbles and pairs interleaved replies by task", () => {
  const { turns, presentations } = prepare([
    reply("a", 9, "已补充数据和表格"),
    prompt("b", 5, "加上进度", { followupTaskId: "b", displayAt: 3 }),
    prompt("a", 4, "补充数据", { followupTaskId: "a" }),
    prompt("steer", 6, "用表格", { deliveryMode: "steer", steeredTaskId: "a" }),
    reply("b", 7, "已加入进度"),
    prompt("system", 10, "换用其它引擎", { triggerKind: "retry_with_runtime", followupTaskId: "retry" }),
    reply("retry", 11, "已重试"),
    prompt("queued", 12, "排队中", { followupTaskId: "q" }),
    { ...reply("q", 13, ""), subKind: "followup_queued" },
  ]);
  assert.deepEqual(turns, [
    { id: "root", prompt: "写一份周报", reply: "周报初稿", at: 1 },
    { id: "a", prompt: "补充数据", reply: "已补充数据和表格", at: 4 },
    { id: "b", prompt: "加上进度", reply: "已加入进度", at: 3 },
    { id: "steer", prompt: "用表格", reply: "已补充数据和表格", at: 6 },
  ]);
  assert.equal(presentations.get("system").kind, "system_notice");
  assert.equal(presentations.has("queued"), false);
});

test("attachment-only turns use filenames and legacy questions cannot take a later system reply", () => {
  const { initial, turns } = prepare([
    { ...prompt("file", 3, "请结合附件继续推进。", { emptyText: true }), artifactIds: ["in"] },
    { ...reply("legacy", 4, ""), artifactIds: ["out"] },
    prompt("pending", 5, "待回复"),
    prompt("system", 6, "切换", { triggerKind: "retry_with_runtime" }),
    reply("retry", 7, "已重试"),
  ], { text: "整理资料\n\n[附件：项目资料.pdf]", attachmentIds: ["in"] });
  assert.equal(initial.text, "整理资料");
  assert.equal(turns[0].prompt, initial.text);
  assert.deepEqual(turns[1], { id: "file", prompt: "项目资料.pdf", reply: "周报.docx", at: 3 });
  assert.equal(turns[2].reply, undefined);
});

test("library receipts group edits across internal events and split at a new user turn", () => {
  const revisions = Array.from({ length: 40 }, (_, index) => ({
    seq: index + 1,
    createdAt: (index + 1) * 1_000,
    projectId: "project",
    actorType: "agent",
    changes: [{ relativePath: "wiki/runbook.md", linesAdded: 1, linesRemoved: 0 }],
  }));
  const { turns } = prepare([
    ...revisions.map((revision) =>
      prompt(`retry:${revision.seq}`, revision.createdAt + 100, "切换执行器", { triggerKind: "retry_with_runtime" }),
    ),
    prompt("follow-up", 20_500, "继续补充项目约定"),
  ]);
  const receipts = buildMatterThreadReceipts({
    revisions,
    executedActions: [],
    threadEntryTimes: turns.map((turn) => turn.at),
  });
  assert.deepEqual(receipts.map(({ firstSeq, lastSeq, revisionCount }) =>
    [firstSeq, lastSeq, revisionCount]), [[1, 20, 20], [21, 40, 20]]);
});

test("navigation reply preview tracks the latest autonomous continuation deliverable", () => {
  const { turns } = prepare([
    prompt("cmd-1", 3, "【Keyline 异步后台命令完成通知】", { triggerKind: "async_command_completed", followupTaskId: "f2" }),
    reply("f2", 4, "正在拉取第二批日志"),
    prompt("cont-1", 5, "【自动衔接下一步：最终验证】", {
      triggerKind: "silent_continuity_advance",
      silentContinuity: true,
      supersededTaskId: "f2",
      followupTaskId: "f3",
    }),
    reply("f3", 6, "最终修复完成并验证通过"),
  ], { result: { text: "正在启动第一轮诊断脚本" } });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].reply, "最终修复完成并验证通过");
});

test("navigation reply preview tracks cross-engine review handoff deliverables", () => {
  const { turns } = prepare([
    {
      id: "mail-relay",
      kind: "mail",
      subKind: "review_request",
      fromAgentId: "agent:lead",
      toAgentId: "agent:lead",
      at: 3,
      title: "独立复核",
      body: "请复审改动",
      metadata: { matterRelay: true, relayIntent: "review", wokenTaskId: "rev-1" },
    },
    {
      id: "review-turn:rev-1",
      kind: "subtask_event",
      subKind: "review_completed",
      taskId: "rev-1",
      fromAgentId: "agent:lead",
      at: 4,
      title: "独立复核",
      body: "四轮复审全部通过，可以合并。",
      metadata: { taskKind: "review", status: "completed" },
    },
  ], { result: { text: "已完成整改，交由 Codex 复审。" } });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].reply, "四轮复审全部通过，可以合并。");
});
