import test from "node:test";
import assert from "node:assert/strict";
import { resolveVirtualAnchor, rowAtOffset, threadLayout, threadWindow, windowTop } from "./virtual-thread.ts";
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

test("adjacent assistant spacing remains stable when the previous row leaves the virtual window", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    kind: "entry", entry: { kind: "timeline", item: { id: String(i) } },
  }));
  const presentations = new Map(items.map(({ entry }) => [entry.item.id, { kind: "followup" }]));
  presentations.set("4", { kind: "hidden" });
  presentations.set("7", { kind: "user_bubble" });
  const data = matterThreadRows(items, presentations, "root", false);
  const sizes = new Map(data.map(r => [r.key, 100 + (r.spaceBefore ? 18 : 0)]));
  assert.equal(sizes.get("0"), 100);
  assert.equal(sizes.get("5"), 118);
  assert.equal(sizes.get("8"), 100);
  const layout = threadLayout(data, sizes, 22);
  const before = threadWindow(layout, 590, 400);
  const after = threadWindow(layout, 608, 400);
  assert.equal(before.start, 0);
  assert.equal(after.start, 1);
  assert.equal(data.slice(after.start, after.end)[0].spaceBefore, true);
  const anchor = { key: "5", top: layout.offsets[layout.indices.get("5")] - 608 };
  assert.deepEqual(threadWindow(layout, windowTop(layout, 400, anchor), 400), after);
});

test("navigation to a clamped edge and measurement converge on the same render window", () => {
  const data = rows.slice(0, 20);
  const layout = threadLayout(data, new Map(), 22);
  for (const key of ["0", "1", "18", "19"]) {
    const y = windowTop(layout, 400, null, key);
    assert.ok(y >= 0 && y <= layout.total - 400);
    const i = rowAtOffset(layout.offsets, y);
    const actual = { key: data[i].key, top: layout.offsets[i] - y };
    assert.deepEqual(threadWindow(layout, y, 400), threadWindow(layout, windowTop(layout, 400, actual), 400));
  }
});

test("virtual rows keep per-round keys across expanded autonomous chains and collapse cleanly to tail", () => {
  const entry = (id, taskId) => ({ kind: "entry", entry: { id, kind: "timeline", item: { id, taskId } } });
  const items = [
    { kind: "entry", entry: { kind: "root_report", id: "root-report" } },
    entry("mail-cmd-1", "root"),
    entry("followup:f2", "f2"),
    entry("mail-cmd-2", "root"),
    entry("followup:f3", "f3"),
  ];
  const presentations = new Map([
    ["mail-cmd-1", { kind: "system_notice" }],
    ["followup:f2", { kind: "followup" }],
    ["mail-cmd-2", { kind: "system_notice" }],
    ["followup:f3", { kind: "followup" }],
  ]);
  const group = {
    id: "autowork:f3",
    tailTaskId: "f3",
    anchorEntryId: "followup:f3",
    phase: "delivered",
    tailStreamingFinal: false,
    taskIds: ["root", "f2", "f3"],
    rounds: [
      { taskId: "root", entry: { id: "root-report" } },
      { taskId: "f2", entry: { id: "followup:f2" } },
      { taskId: "f3", entry: { id: "followup:f3" } },
    ],
  };
  const autonomousWork = {
    groups: [group],
    groupByAnchorEntryId: new Map([["followup:f3", group]]),
    roundByEntryId: new Map([
      ["root-report", { group, round: { taskId: "root" }, index: 0, role: "head" }],
      ["followup:f2", { group, round: { taskId: "f2" }, index: 1, role: "middle" }],
      ["followup:f3", { group, round: { taskId: "f3" }, index: 2, role: "tail" }],
    ]),
    foldedTriggerEntryIds: new Set(["mail-cmd-1", "mail-cmd-2"]),
    foldedEntryIds: new Set(["root-report", "mail-cmd-1", "followup:f2", "mail-cmd-2"]),
    groupByTaskId: new Map([["root", group], ["f2", group], ["f3", group]]),
  };

  // Expanded (default): every round keeps its own permanent entry key so upward prepends preserve VirtualThread anchors
  const expanded = matterThreadRows(items, presentations, "root", true, autonomousWork);
  assert.deepEqual(expanded.map((row) => row.key), ["root", "root-report", "followup:f2", "followup:f3"]);
  assert.equal(expanded[1].autonomousStep?.hasNext, true);
  assert.equal(expanded[2].autonomousStep?.hasNext, true);
  assert.equal(expanded[3].autonomousStep?.hasNext, false);
  assert.equal(expanded[2].spaceBefore, undefined, "same-chain steps must not add extra assistant gap");
  assert.equal(expanded[3].spaceBefore, undefined);

  // Collapsed: only tail remains, keeping its permanent entry key and foldedTaskIds
  const collapsed = matterThreadRows(items, presentations, "root", true, autonomousWork, new Set(["f3"]));
  assert.deepEqual(collapsed.map((row) => row.key), ["root", "followup:f3"]);
  assert.equal(collapsed[1].taskId, "f3");
  assert.equal(collapsed[1].autonomousStep?.collapsed, true);
  assert.deepEqual(collapsed[1].foldedTaskIds, ["root", "f2", "f3"]);
  assert.deepEqual(collapsed[1].absorbsKeys, ["root-report", "followup:f2", "followup:f3"]);
});

test("multi-anchor resolution falls back to next surviving row or absorbing tail instead of jumping to bottom", () => {
  const prependedRows = [
    { key: "p0", estimate: 200 },
    { key: "p1", estimate: 200 },
    { key: "p2", estimate: 200 },
    { key: "p3", estimate: 200 },
    { key: "followup:f5", estimate: 200 },
    { key: "followup:f6", estimate: 200 },
    { key: "followup:f7", estimate: 200 },
    { key: "followup:f8", estimate: 200 },
  ];
  const layout = threadLayout(prependedRows, new Map(), 22);

  // Leading trigger "mail-cmd-4" vanished on prepend, but "followup:f5" survived in the anchor stack
  const anchors = [
    { key: "mail-cmd-4", top: 8 },
    { key: "followup:f5", top: 44 },
    { key: "followup:f6", top: 266 },
  ];
  const top = windowTop(layout, 400, anchors, undefined, prependedRows);
  assert.equal(top, layout.offsets[4] - 44, "must anchor to surviving followup:f5 rather than bottom");

  // Collapsing while anchored on head ("followup:f5") resolves smoothly to absorbing tail ("followup:f8")
  const collapsedRows = [
    { key: "p0", estimate: 200 },
    { key: "p1", estimate: 200 },
    { key: "followup:f8", estimate: 200, absorbsKeys: ["followup:f5", "followup:f6", "followup:f7", "followup:f8"] },
  ];
  const collapsedLayout = threadLayout(collapsedRows, new Map(), 22);
  const collapsedTop = windowTop(collapsedLayout, 400, [{ key: "followup:f5", top: 20, docTop: 464 }], undefined, collapsedRows);
  assert.equal(collapsedTop, Math.max(0, Math.min(collapsedLayout.offsets[2] - 20, collapsedLayout.total - 400)));
  const resolvedCollapse = resolveVirtualAnchor(collapsedLayout, [{ key: "followup:f5", top: 20, docTop: 464 }], collapsedRows);
  assert.equal(resolvedCollapse?.anchor.key, "followup:f8");
  assert.equal(resolvedCollapse?.anchor.docTop, 464, "must preserve scroll-invariant docTop across collapse");

  // Custom overscan buffer keeps a wider mounted window for large histories
  const flow = threadLayout(rows, new Map(), 22);
  const defaultWin = threadWindow(flow, 4000, 800);
  const wideWin = threadWindow(flow, 4000, 800, 2000);
  assert.ok(wideWin.start < defaultWin.start && wideWin.end > defaultWin.end);
});
