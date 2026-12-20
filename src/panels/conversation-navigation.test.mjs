import assert from "node:assert/strict";
import test from "node:test";
import { chatNavigationTurns, currentTurnIndex, previewPrompt, previewText, withChatHistory } from "./conversation-navigation.ts";

function page(...ids) {
  return {
    channelId: "chat",
    hasEarlier: true,
    runs: ids.map((id) => ({ id })),
    messages: ids.map((runId) => ({ id: "u-" + runId, runId, role: "user", text: runId })),
  };
}

test("one navigation mark per prompted run with the last visible reply, ignoring trace-only runs", () => {
  const turns = chatNavigationTurns(
    [{ id: "a" }, { id: "trace" }, { id: "b", status: "running" }],
    new Map([
      ["a", [
        { role: "user", text: "整理资料\n\n[附件：周报.pdf]", attachments: [{ name: "周报.pdf" }], createdAt: 3 },
        { role: "assistant", text: "稍等" },
        { role: "assistant", text: "整理好了" },
        { role: "assistant", text: "" },
      ]],
      ["trace", [{ role: "assistant", text: "工作过程" }]],
      ["b", [{ role: "user", text: "", attachments: [{ name: "附件.png" }], createdAt: 7 }]],
    ]),
  );
  assert.deepEqual(turns[0], { id: "a", prompt: "整理资料", reply: "整理好了", at: 3 });
  assert.equal(turns.length, 2);
  assert.equal(turns[1].prompt, "附件.png");
  assert.ok(turns[1].reply);
});

test("previews remove markdown formatting and compact code and links", () => {
  assert.equal(previewPrompt("[参考文档：计划 (docId: 123)]\n\n给我总结重点"), "给我总结重点");
  assert.equal(previewPrompt("[参考文档：计划 (docId: 123)]"), "计划");
  assert.equal(previewText("## **更新**\n见 [说明](https://example.com) 和 `read_me`"), "更新 见 说明 和 read_me");
  assert.doesNotMatch(previewText("示例\n```js\nlet counter = 0"), /counter/);
});

test("history keeps older pages when new turns arrive and discards rewound turns", () => {
  const history = { ...page("1", "2", "3", "4"), hasEarlier: false };
  const live = page("3", "4", "5");
  live.messages[0].text = "updated";
  const combined = withChatHistory(live, history);
  assert.deepEqual(combined.runs.map((r) => r.id), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(combined.messages.map((m) => m.text), ["1", "2", "updated", "4", "5"]);
  assert.equal(combined.hasEarlier, false);
  assert.deepEqual(withChatHistory(page("2", "new"), history).runs.map((r) => r.id), ["1", "2", "new"]);
});

test("history is isolated by channel and cannot be spliced across a gap", () => {
  const live = page("3", "4");
  assert.equal(withChatHistory(live, { ...page("1", "3"), channelId: "other" }), live);
  assert.equal(withChatHistory(live, page("1", "2")), live);
  const complete = { ...live, hasEarlier: false };
  assert.equal(withChatHistory(complete, page("1", "3")), complete);
});

test("current turn tracks variable heights at the reading line in logarithmic time", () => {
  const starts = [25, 90, 1600, 1800];
  for (const [line, index] of [[0, 0], [25, 0], [90, 1], [1599, 1], [1600, 2], [2200, 3]]) {
    assert.equal(currentTurnIndex(starts.length, (i) => starts[i], line), index);
  }
  let reads = 0;
  assert.equal(currentTurnIndex(500, (i) => { reads++; return i * 100; }, 12340), 123);
  assert.ok(reads <= 9);
});
