import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import * as navigation from "./conversation-navigation.ts";
import { distanceFromBottom } from "./conversation-stream-scroll.ts";
import { trFor } from "../shared/i18n.ts";

const source = readFileSync(new URL("./ConversationNavigator.tsx", import.meta.url), "utf8");
const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
const turns = Array.from({ length: 120 }, (_, i) => ({ id: `mail:${i}`, prompt: `问题 ${i}`, reply: `回复 ${i}`, at: i }));

// Mount the rail against a changing subset of DOM anchors. Layout effects must
// rebind even when the full list of turns stays the same.
function mount(props) {
  const slots = [], effects = [];
  let cursor, marks, preview, earlier, anchors;
  const hooks = {
    useId: () => "preview", useCallback: fn => slots[cursor++] ??= fn, useMemo: fn => fn(),
    useRef: initial => slots[cursor++] ??= { current: initial },
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], next => { slots[i] = next; }];
    },
    useLayoutEffect(fn, deps) {
      const i = cursor++;
      const last = slots[i];
      if (!last || deps.some((d, j) => d !== last.deps[j])) {
        effects.push(() => { last?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
      }
    },
  };
  hooks.useEffect = hooks.useLayoutEffect;
  const streamEl = {
    clientHeight: 400, scrollHeight: 2000, scrollTop: 0,
    contains: el => el === gap.nextElementSibling,
    getBoundingClientRect: () => ({ top: 0 }),
    addEventListener(name, fn) { this[name] = fn; },
    removeEventListener(name) { delete this[name]; },
  };
  const gap = {
    top: 500,
    getBoundingClientRect: () => ({ top: gap.top - streamEl.scrollTop }),
    nextElementSibling: { getBoundingClientRect: () => ({ top: gap.top + 32 - streamEl.scrollTop }) },
  };
  const thread = { rows: [], scans: 0 };
  const contentEl = {
    querySelectorAll(selector) {
      if (!props.virtual) return anchors;
      assert.ok(selector.includes(":scope > .pp-virtual-thread > [data-virtual-key] > [data-nav-turn]"));
      assert.ok(selector.includes("[data-prompt-id]"));
      thread.scans++;
      return thread.rows;
    },
    querySelector(selector) {
      if (selector === ":scope > .pp-virtual-thread") return props.virtual ? thread : null;
      const rows = props.virtual ? thread.rows : anchors;
      return rows.find(a => selector.includes(`"${a.dataset.navTurn}"`));
    },
  };
  const rail = {
    parentElement: streamEl, scrollTop: 0, clientHeight: 364,
    querySelector(selector) {
      const index = selector === '[tabindex="0"]' ? marks.findIndex(m => m.tabIndex === 0)
        : Number(selector.match(/"(\d+)"/)[1]);
      return { offsetTop: index * 13, offsetHeight: 13, focus: () => { this.focused = index; } };
    },
  };
  function element(type, props) {
    if (typeof type === "function") return type(props);
    if (props.className === "conversation-nav-marks") props.ref.current = rail;
    if (props.className === "conversation-nav-earlier") earlier = props;
    if (props.className === "conversation-history-earlier") {
      if (props.ref) props.ref.current = gap;
      earlier = props.children;
    }
    if (props["data-turn-index"] !== undefined) marks.push(props);
    if (props.role === "tooltip") preview = props;
    return props;
  }
  const modules = {
    react: hooks, "react/jsx-runtime": { jsx: element, jsxs: element },
    "../../packages/ui/index.js": { Button: "button" },
    "./conversation-navigation": navigation, "./conversation-stream-scroll": { distanceFromBottom },
    "../shared/i18n": { useI18n: () => ({ tr: trFor.bind(null, "zh-CN") }), formatDateTime: () => "" },
  };
  const module = {};
  runInNewContext(code, {
    module, require: name => modules[name], CSS: { escape: id => id },
    window: { requestAnimationFrame: fn => { gap.afterCommit = fn; } },
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class {
      constructor(fn) { this.callback = fn; }
      observe(node, options) {
        assert.equal(node, thread);
        assert.deepEqual(structuredClone(options), { childList: true });
        thread.changed = this.callback;
      }
      disconnect() { delete thread.changed; }
    },
  });
  const scroll = { streamEl, contentEl, unpin() {}, isPinned: () => Boolean(streamEl.pinned) };
  function render(loaded = props.loadedTurns ?? props.turns ?? []) {
    if (props.loadedTurns) props.loadedTurns = loaded;
    anchors = loaded.map(({ id }, i) => ({
      dataset: { navTurn: id }, getBoundingClientRect: () => ({ top: 500 * i - streamEl.scrollTop }),
    }));
    for (let pass = 0; pass < 4; pass++) {
      cursor = 0;
      marks = [];
      preview = earlier = null;
      const Component = props.loadNewer ? module.exports.ConversationHistoryGap
        : props.loadEarlier ? module.exports.ConversationHistoryTop : module.exports.ConversationNavigator;
      Component({ ...props, scroll });
      if (!effects.length) return { marks, preview, earlier, current: marks.findIndex(m => m["aria-current"] === "location") };
      effects.splice(0).forEach(fn => fn());
    }
    assert.fail("navigation effects did not settle");
  }
  return { render, streamEl, rail, gap, thread };
}

test("virtual windows follow visible replies and delegate mounted and unmounted jumps to the list", () => {
  const requested = [];
  const { render, thread, streamEl } = mount({
    virtual: true, turns, loadedTurns: turns.slice(80), onRequestTurn: id => requested.push(id),
    onJumpToLoadedTurn: () => assert.fail("virtual jumps must use the list"),
  });
  assert.equal(render().current, -1);
  const row = (dataset, top) => ({ dataset, getBoundingClientRect: () => ({ top: top - streamEl.scrollTop }) });
  thread.rows = [
    row({ promptId: "mail:87" }, 0), row({ promptId: "mail:87" }, 250),
    row({ navTurn: "mail:88" }, 500),
  ];
  thread.changed();
  assert.equal(render().current, 87);
  streamEl.scrollTop = 450;
  streamEl.scroll();
  const { current, marks } = render();
  assert.equal(current, 88);
  assert.equal(thread.scans, 2, "scrolling alone must not rebuild mounted anchors");
  for (const index of [88, 90, 1]) marks[index].onClick();
  assert.deepEqual(requested, ["mail:88", "mail:90", "mail:1"]);
  assert.equal(streamEl.scrollTop, 450);
  thread.rows = [row({ promptId: "mail:100" }, 420)];
  thread.changed();
  assert.equal(render().current, 100);
  thread.rows = [];
  thread.changed();
  assert.equal(render().current, -1);
});

test("virtual history owns scroll restoration for both the top and the gap", async () => {
  const loadEarlier = async beforeCommit => { beforeCommit(); };
  const top = mount({ virtual: true, loadEarlier });
  top.render().earlier.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(top.render().earlier.children, "加载更早的记录");
  const { render, streamEl, gap } = mount({ virtual: true, loadEarlier, loadNewer: async () => {} });
  streamEl.scrollTop = 800;
  render();
  streamEl.scrollTop = 440;
  streamEl.scroll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gap.afterCommit, undefined);
});

test("a full rail maps sparse anchors to global positions and requests an unmounted turn by id", () => {
  const requested = [];
  const loadedTurns = [turns[90], turns[114], turns[117]];
  const { render, streamEl, rail } = mount({
    turns, loadedTurns, onRequestTurn: id => requested.push(id),
    onJumpToLoadedTurn: () => requested.push(`cancel at ${streamEl.scrollTop}`),
  });
  const { marks, current } = render();
  assert.equal(marks.length, 120);
  assert.equal(current, 90);
  assert.ok(rail.scrollTop > 0);
  streamEl.scrollTop = 450;
  streamEl.scroll();
  assert.equal(render().current, 114);
  streamEl.scrollTop = 1600;
  streamEl.scroll();
  assert.equal(render().current, 117);
  marks[2].onClick();
  assert.deepEqual(requested, ["mail:2"]);
  streamEl.scrollTop = 0;
  const earlier = render([turns[2], ...loadedTurns]);
  assert.equal(earlier.current, 2);
  earlier.marks[90].onClick();
  assert.equal(render().current, 90);
  assert.deepEqual(requested, ["mail:2", "cancel at 0"]);
});

test("automated pages still expose keyboard navigation and previews for the whole history", () => {
  const { render, rail } = mount({ turns, loadedTurns: [], onRequestTurn() {} });
  const { marks, current } = render();
  assert.equal(current, -1);
  assert.deepEqual(marks.filter(m => m.tabIndex === 0), [marks[119]]);
  for (const [key, index] of [["Home", 0], ["End", 119]]) {
    marks[30].onKeyDown({ key, preventDefault() {}, stopPropagation() {} });
    assert.equal(rail.focused, index);
  }
  marks[65].onPointerEnter({ currentTarget: { getBoundingClientRect: () => ({ top: 20, height: 13 }) } });
  const { preview } = render();
  assert.equal(preview.children[0].children, "问题 65");
  assert.equal(preview.children[1].children, "回复 65");
  assert.equal(preview.children[2].children[0].children.join(""), "66 / 120");
});

test("a lone prompt on an earlier page remains reachable without changing one-turn chats", () => {
  const single = turns.slice(0, 1);
  assert.equal(mount({ turns: single }).render().marks.length, 0);
  let requested;
  mount({ turns: single, loadedTurns: [], onRequestTurn: id => { requested = id; } }).render().marks[0].onClick();
  assert.equal(requested, single[0].id);
});

test("normal chat history still jumps to the turn just before the previous page", async () => {
  const props = { turns: turns.slice(-2), onLoadEarlier: async () => { props.turns = turns.slice(-5); } };
  const { render } = mount(props);
  await render().earlier.onClick();
  assert.equal(render().current, 2);
});

test("the gap only fetches on approach, deduplicates requests and retries failures on click", async () => {
  const first = Promise.withResolvers();
  let calls = 0;
  const { render, streamEl } = mount({ loadNewer: () => ++calls === 1 ? first.promise : Promise.resolve() });
  const button = render().earlier;
  assert.equal(button.children, "加载后续记录");
  streamEl.scrollTop = 50;
  streamEl.scroll();
  assert.equal(calls, 0);
  streamEl.scrollTop = 150;
  streamEl.scroll();
  button.onClick();
  assert.equal(calls, 1);
  assert.equal(render().earlier.disabled, true);
  first.reject(new Error("offline"));
  await new Promise(resolve => setImmediate(resolve));
  const retry = render().earlier;
  assert.equal(retry.children, "加载失败，点击重试");
  assert.equal(streamEl.scroll, undefined);
  retry.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(render().earlier.children, "加载后续记录");
  assert.equal(streamEl.scrollTop, 150);
});

test("approaching from the newer page keeps its first row in place and respects a return to latest", async () => {
  let calls = 0;
  const { render, streamEl, gap } = mount({
    loadNewer: () => assert.fail("wrong direction"),
    loadEarlier: async beforeCommit => { calls++; beforeCommit(); gap.top += 800; },
  });
  streamEl.scrollTop = 800;
  render();
  streamEl.scrollTop = 440;
  streamEl.scroll();
  assert.equal(calls, 1);
  gap.afterCommit();
  assert.equal(streamEl.scrollTop, 1240);
  await new Promise(resolve => setImmediate(resolve));
  render();
  streamEl.pinned = true;
  streamEl.scrollTop = 1200;
  streamEl.scroll();
  assert.equal(calls, 1);
});

test("the history loader and message window cannot reuse the same React key on task switches", () => {
  const view = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  const keyOf = name => {
    const start = view.indexOf("<" + name);
    const tag = view.slice(start, view.indexOf(">", start));
    const key = tag.match(/\bkey=\{([^\s]+)\}/)?.[1];
    assert.ok(key, name + " must reset on a task switch");
    return key;
  };
  assert.notEqual(keyOf("ConversationHistoryTop"), keyOf("VirtualThread"));
});

test("top history loader ignores scrollTop clamping when content shrinks on collapse, but still loads on genuine upward scroll or wheel", async () => {
  let calls = 0;
  const { render, streamEl } = mount({
    virtual: true,
    loadEarlier: async () => { calls++; },
  });
  streamEl.scrollHeight = 2000;
  streamEl.scrollTop = 900;
  render();

  // Collapsing a long timeline shrinks scrollHeight and clamps scrollTop to 0 -> must NOT trigger loadEarlier
  streamEl.scrollHeight = 600;
  streamEl.scrollTop = 0;
  streamEl.scroll();
  assert.equal(calls, 0);

  // Genuine upward wheel when collapsed page fits inside viewport (scrollHeight <= clientHeight) -> MUST trigger loadEarlier
  streamEl.scrollHeight = 400;
  streamEl.clientHeight = 400;
  streamEl.scrollTop = 0;
  streamEl.wheel({ deltaY: -120 });
  assert.equal(calls, 1);

  // While VirtualThread still has unmounted earlier rows (data-virtual-start > 0), must NOT fetch earlier page prematurely
  const unmountedTop = mount({
    virtual: true,
    loadEarlier: async () => { calls++; },
  });
  unmountedTop.thread.dataset = { virtualStart: "5" };
  unmountedTop.streamEl.scrollHeight = 2000;
  unmountedTop.streamEl.scrollTop = 300;
  unmountedTop.render();
  unmountedTop.streamEl.scrollTop = 20;
  unmountedTop.streamEl.scroll();
  unmountedTop.streamEl.wheel({ deltaY: -120 });
  assert.equal(calls, 1, "must wait until virtualStart === 0 before requesting earlier page");
});
