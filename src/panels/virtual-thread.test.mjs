import test from "node:test";
import assert from "node:assert/strict";
import { rowAtOffset, threadLayout, threadWindow } from "./virtual-thread.ts";
import { matterThreadRows } from "./matter-thread-rows.ts";

const rows = Array.from({ length: 2000 }, (_, n) => ({ key: String(n), estimate: n % 2 ? 190 : 84 }));
test("only a buffered window mounts while spacers preserve the document height", () => {
  const sizes = new Map([["0", 92.5], ["911", 7800], ["998", 49.25]]);
  const flow = threadLayout(rows, sizes, 22);
  for (const y of [-90, 0, 36, 5250, flow.offsets[911] + 3250, flow.total - 800, flow.total]) {
    const { start, end, before, after } = threadWindow(flow, y, 800);
    assert.ok(end - start > 0 && end - start < 24);
    const rendered = threadLayout(rows.slice(start, end), sizes, 22);
    assert.equal(before + rendered.total + after, flow.total);
    assert.ok(start <= rowAtOffset(flow.offsets, y) && end > rowAtOffset(flow.offsets, y + 800));
  }
  assert.deepEqual(threadWindow(threadLayout([], sizes, 22), 0, 800), { start: 0, end: 0, before: 0, after: 0 });
  assert.equal(rowAtOffset(flow.offsets, flow.offsets[1]), 1);
});

test("stable IDs retain the reading line when prepending and resizing messages", () => {
  const key = "1600", top = -47;
  for (const collection of [rows.slice(1200), rows, rows.slice(100)]) {
    for (const gap of [16, 22]) {
      const flow = threadLayout(collection, new Map([["1550", 1083], ["1600", 2300]]), gap);
      const i = flow.indices.get(key);
      const scroll = flow.offsets[i] - top;
      const win = threadWindow(flow, scroll, 670);
      assert.equal(collection[rowAtOffset(flow.offsets, scroll)].key, key);
      assert.ok(i >= win.start && i < win.end);
      assert.equal(flow.offsets[i] - scroll, top);
    }
  }
});

test("virtual rows skip hidden events and distinguish a loaded prompt from an unmounted reply", () => {
  const entry = (id, taskId) => ({ kind: "entry", entry: { id, kind: "timeline", item: { id, taskId } } });
  const items = [
    { kind: "entry", entry: { kind: "root_report", id: "root-report" } },
    entry("hidden"), entry("user", "root"), entry("reply", "followup"),
    { kind: "receipt", receipt: { id: "action" } }, { kind: "gap" }, entry("automatic", "other"),
  ];
  const presentations = new Map([
    ["hidden", { kind: "hidden" }], ["user", { kind: "user_bubble" }],
    ["reply", { kind: "followup" }], ["automatic", { kind: "followup" }],
  ]);
  const visible = matterThreadRows(items, presentations, "root", true);
  assert.deepEqual(visible.map(row => row.key), ["root", "root-report", "user", "reply", "action", "history-gap", "automatic"]);
  assert.deepEqual(visible.map(row => row.promptId), ["root", "root", "user", "user", "user", undefined, undefined]);
  assert.equal(visible.find(row => row.taskId === "root").key, "root-report");
  assert.equal(visible.find(row => row.taskId === "followup").key, "reply");
  assert.equal(matterThreadRows([], presentations, "root", false).length, 0);
});
