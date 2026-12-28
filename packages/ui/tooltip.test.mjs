import test from "node:test";
import assert from "node:assert/strict";
import { attachTooltip, resolveTooltipDelayMs } from "./tooltip.js";

class FakeEventTarget {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn, opts) {
    const list = this._listeners.get(type) ?? [];
    list.push(fn);
    this._listeners.set(type, list);
    if (opts && typeof opts === "object" && opts.signal) {
      opts.signal.addEventListener("abort", () => {
        const cur = this._listeners.get(type) ?? [];
        this._listeners.set(type, cur.filter((item) => item !== fn));
      }, { once: true });
    }
  }
  dispatch(type, event = {}) {
    const list = [...(this._listeners.get(type) ?? [])];
    const evt = {
      type,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      ...event,
    };
    for (const fn of list) fn(evt);
    return evt;
  }
}

function createFakeEnv() {
  let now = 10_000;
  let nextTimerId = 1;
  const timers = new Map();

  const origDateNow = Date.now;
  Date.now = () => now;

  const viewport = new FakeEventTarget();
  viewport.setTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, at: now + ms });
    return id;
  };
  viewport.clearTimeout = (id) => {
    timers.delete(id);
  };
  viewport.getComputedStyle = () => ({
    overflowX: "visible",
    overflowY: "visible",
    getPropertyValue: (name) => (name === "--keyline-tooltip-gap" ? "5px" : ""),
  });

  const document = new FakeEventTarget();
  document.defaultView = viewport;
  document.activeElement = null;
  document.documentElement = { clientWidth: 1000, clientHeight: 800 };

  function advance(ms) {
    now += ms;
    while (true) {
      let earliestId = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.at <= now && entry.at < earliestAt) {
          earliestId = id;
          earliestAt = entry.at;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      entry.fn();
    }
  }

  function makeAnchor({ delay, placement = "down", text = "提示", hasPopup = false, expanded = false, popover = true } = {}) {
    const styleMap = new Map();
    const attrs = new Map();
    let popoverOpen = false;

    const trigger = {
      _focusVisible: false,
      _hasPopup: hasPopup,
      _expanded: expanded,
      matches(sel) {
        if (sel === ":focus-visible") return this._focusVisible;
        return false;
      },
      closest() { return null; },
    };

    const tooltip = {
      contains: (node) => node === tooltip,
      textContent: text,
      childElementCount: 0,
      style: {
        setProperty: (k, v) => styleMap.set(k, v),
        removeProperty: (k) => styleMap.delete(k),
        getPropertyValue: (k) => styleMap.get(k) ?? "",
      },
      hasAttribute: (k) => attrs.has(`tip:${k}`),
      setAttribute: (k, v) => attrs.set(`tip:${k}`, String(v)),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 80, height: 24, right: 80, bottom: 24 }),
      matches: (sel) => (sel === ":popover-open" ? popoverOpen : false),
      ...(popover ? {
        showPopover() { popoverOpen = true; },
        hidePopover() { popoverOpen = false; },
      } : {}),
    };

    const anchor = new FakeEventTarget();
    anchor.ownerDocument = document;
    anchor.isConnected = true;
    anchor.hidden = false;
    anchor.parentElement = null;
    anchor.closest = () => null;
    anchor.dataset = {
      placement,
      ...(delay !== undefined ? { tooltipDelay: String(delay) } : {}),
    };
    anchor.querySelector = (sel) => {
      if (sel === ":scope > .keyline-tooltip") return tooltip;
      if (sel === "[aria-haspopup]") return trigger._hasPopup ? trigger : null;
      if (sel === '[aria-haspopup][aria-expanded="true"]') {
        return trigger._hasPopup && trigger._expanded ? trigger : null;
      }
      return null;
    };
    anchor.hasAttribute = (k) => attrs.has(k);
    anchor.setAttribute = (k, v) => attrs.set(k, String(v));
    anchor.removeAttribute = (k) => attrs.delete(k);
    anchor.contains = (node) => node === anchor || node === trigger || node === tooltip;
    anchor.getBoundingClientRect = () => ({ left: 200, top: 200, right: 224, bottom: 224, width: 24, height: 24 });
    anchor.getClientRects = () => [{ left: 200, top: 200, width: 24, height: 24 }];

    return {
      anchor,
      tooltip,
      trigger,
      styleMap,
      isVisible: () => anchor.hasAttribute("data-tooltip-visible"),
      isPopoverOpen: () => popoverOpen,
    };
  }

  function restore() {
    Date.now = origDateNow;
  }

  return { document, viewport, advance, makeAnchor, restore };
}

test("resolveTooltipDelayMs maps presets and numeric delays", () => {
  assert.equal(resolveTooltipDelayMs("instant"), 0);
  assert.equal(resolveTooltipDelayMs("default"), 380);
  assert.equal(resolveTooltipDelayMs(undefined), 380);
  assert.equal(resolveTooltipDelayMs("slow"), 550);
  assert.equal(resolveTooltipDelayMs("250"), 250);
  assert.equal(resolveTooltipDelayMs("-10"), 380);
});

test("instant tooltip shows immediately on pointerenter", () => {
  const env = createFakeEnv();
  try {
    const item = env.makeAnchor({ delay: "instant", text: "说明文字" });
    const detach = attachTooltip(item.anchor);

    item.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    assert.equal(item.isVisible(), true);
    assert.equal(item.isPopoverOpen(), true);

    item.anchor.dispatch("pointerleave");
    assert.equal(item.isVisible(), false);
    assert.equal(item.isPopoverOpen(), false);
    detach();
  } finally {
    env.restore();
  }
});

test("right tooltip prefers the right, then left, then vertical placement within viewport insets", () => {
  const env = createFakeEnv();
  try {
    const item = env.makeAnchor({ delay: "instant", placement: "right" });
    const detach = attachTooltip(item.anchor);
    item.anchor.dispatch("pointerenter");
    const position = () => [
      item.anchor.dataset.tooltipSide,
      item.styleMap.get("--keyline-tooltip-x"),
      item.styleMap.get("--keyline-tooltip-y"),
    ];
    assert.deepEqual(position(), ["right", "229px", "200px"]);
    const move = (left, top, width) => {
      item.anchor.getBoundingClientRect = () => ({ left, top, width, height: 24, right: left + width, bottom: top + 24 });
      env.viewport.dispatch("scroll");
      return position();
    };
    assert.deepEqual(move(883, 0, 24), ["right", "912px", "8px"]);
    assert.deepEqual(move(884, 776, 24), ["left", "799px", "768px"]);
    assert.deepEqual(move(50, 200, 900), ["down", "460px", "229px"]);
    assert.deepEqual(move(50, 776, 900), ["up", "460px", "747px"]);
    detach();
  } finally {
    env.restore();
  }
});

test("interacting with a side preview keeps its controls steady as the preview grows", () => {
  const env = createFakeEnv();
  try {
    const item = env.makeAnchor({ delay: "instant", placement: "right" });
    const detach = attachTooltip(item.anchor, { hoverable: true });
    item.anchor.dispatch("pointerenter");
    const top = () => item.styleMap.get("--keyline-tooltip-y");
    assert.equal(top(), "200px");
    const matches = item.tooltip.matches;
    item.tooltip.matches = selector => selector.includes(":hover") || matches(selector);
    const resize = height => {
      item.tooltip.getBoundingClientRect = () => ({ top: 200, width: 80, height });
      env.viewport.dispatch("resize");
    };
    resize(80);
    assert.equal(top(), "200px");
    resize(700);
    assert.equal(top(), "92px");
    detach();
  } finally {
    env.restore();
  }
});

test("only native right placement uses a row reference, and clipping still follows the trigger", () => {
  const env = createFakeEnv();
  try {
    const row = { getBoundingClientRect: () => ({ left: 100, top: 180, width: 400, height: 52, right: 500, bottom: 232 }) };
    for (const [placement, popover, x, y] of [
      ["right", true, "505px", "194px"],
      ["up", true, "172px", "171px"],
      ["down", true, "172px", "229px"],
      ["right", false, "-28px", undefined],
    ]) {
      const item = env.makeAnchor({ delay: "instant", placement, popover });
      item.anchor.closest = (selector) => selector === "[data-tooltip-reference]" ? row : null;
      const detach = attachTooltip(item.anchor);
      item.anchor.dispatch("pointerenter");
      assert.equal(item.styleMap.get("--keyline-tooltip-x"), x);
      assert.equal(item.styleMap.get("--keyline-tooltip-y"), y);
      if (popover) {
        item.anchor.getBoundingClientRect = () => ({ left: 200, top: -24, width: 24, height: 24, right: 224, bottom: 0 });
        env.viewport.dispatch("scroll");
        assert.equal(item.isVisible(), false);
      }
      detach();
    }
  } finally {
    env.restore();
  }
});

test("default tooltip waits 380ms, cancels on early leave, and warms up adjacent icon tooltips", () => {
  const env = createFakeEnv();
  try {
    const copyBtn = env.makeAnchor({ delay: "default", text: "复制" });
    const saveBtn = env.makeAnchor({ delay: "default", text: "存为常用流程" });
    const slowBtn = env.makeAnchor({ delay: "slow", text: "补充说明" });
    const d1 = attachTooltip(copyBtn.anchor);
    const d2 = attachTooltip(saveBtn.anchor);
    const d3 = attachTooltip(slowBtn.anchor);

    // Brief sweep across copyBtn (< 380ms) does not flash tooltip
    copyBtn.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    env.advance(200);
    assert.equal(copyBtn.isVisible(), false);
    copyBtn.anchor.dispatch("pointerleave");
    env.advance(500);
    assert.equal(copyBtn.isVisible(), false);

    // Hovering for 380ms opens tooltip
    copyBtn.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    env.advance(379);
    assert.equal(copyBtn.isVisible(), false);
    env.advance(1);
    assert.equal(copyBtn.isVisible(), true);

    // Sliding to sibling icon within 320ms opens immediately (warmup)
    copyBtn.anchor.dispatch("pointerleave");
    assert.equal(copyBtn.isVisible(), false);
    env.advance(100);
    saveBtn.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    assert.equal(saveBtn.isVisible(), true);

    // Slow labeled-control tooltip still waits 550ms even during warmup
    saveBtn.anchor.dispatch("pointerleave");
    env.advance(50);
    slowBtn.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    assert.equal(slowBtn.isVisible(), false);
    env.advance(549);
    assert.equal(slowBtn.isVisible(), false);
    env.advance(1);
    assert.equal(slowBtn.isVisible(), true);

    // After leaving for > 320ms, warmup expires and default tooltip waits 380ms again
    slowBtn.anchor.dispatch("pointerleave");
    env.advance(400);
    copyBtn.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    assert.equal(copyBtn.isVisible(), false);
    env.advance(380);
    assert.equal(copyBtn.isVisible(), true);

    d1();
    d2();
    d3();
  } finally {
    env.restore();
  }
});

test("hoverable previews load only when visible, survive crossing the gap and close on row click", () => {
  const env = createFakeEnv();
  try {
    const item = env.makeAnchor({ placement: "right", hasPopup: true });
    const changes = [];
    const detach = attachTooltip(item.anchor, { hoverable: true, onOpenChange: open => changes.push(open) });
    item.anchor.dispatch("pointerenter");
    env.advance(100);
    item.anchor.dispatch("pointerleave");
    env.advance(500);
    assert.deepEqual(changes, []);
    item.anchor.dispatch("pointerenter");
    env.advance(380);
    item.anchor.dispatch("pointerleave");
    env.advance(80);
    item.anchor.dispatch("pointerenter");
    item.anchor.dispatch("pointerdown", { target: item.tooltip });
    env.advance(300);
    assert.deepEqual(changes, [true]);
    item.anchor.dispatch("pointerdown", { target: item.trigger });
    assert.deepEqual(changes, [true, false]);
    detach();
  } finally {
    env.restore();
  }
});

test("crossing another row to reach preview controls keeps the original preview open", () => {
  const env = createFakeEnv();
  try {
    const first = env.makeAnchor({ placement: "right" });
    const next = env.makeAnchor({ placement: "right" });
    const detachFirst = attachTooltip(first.anchor, { hoverable: true });
    const detachNext = attachTooltip(next.anchor, { hoverable: true });
    first.anchor.dispatch("pointerenter");
    env.advance(380);
    first.anchor.dispatch("pointerleave");
    next.anchor.dispatch("pointerenter");
    env.advance(100);
    assert.equal(first.isVisible(), true);
    assert.equal(next.isVisible(), false);
    next.anchor.dispatch("pointerleave");
    first.anchor.dispatch("pointerenter", { target: first.tooltip });
    env.advance(250);
    assert.equal(first.isVisible(), true);
    assert.equal(next.isVisible(), false);

    first.anchor.dispatch("pointerleave");
    next.anchor.dispatch("pointerenter");
    env.advance(250);
    assert.equal(first.isVisible(), false);
    assert.equal(next.isVisible(), true);
    detachFirst();
    detachNext();
  } finally {
    env.restore();
  }
});

test("mouse click focus does not stick tooltip open; keyboard focus-visible shows immediately", () => {
  const env = createFakeEnv();
  try {
    const item = env.makeAnchor({ delay: "default", text: "删除任务" });
    const detach = attachTooltip(item.anchor);

    // Mouse focus (not :focus-visible) should NOT open tooltip
    item.trigger._focusVisible = false;
    item.anchor.dispatch("focusin", { target: item.trigger });
    assert.equal(item.isVisible(), false);

    // Keyboard focus (:focus-visible) opens immediately
    item.trigger._focusVisible = true;
    item.anchor.dispatch("focusin", { target: item.trigger });
    assert.equal(item.isVisible(), true);

    // Escape dismisses visible tooltip
    env.document.dispatch("keydown", { key: "Escape", target: item.trigger });
    assert.equal(item.isVisible(), false);
    detach();
  } finally {
    env.restore();
  }
});

test("pointerdown cancels pending tooltip and suppresses tooltips while popup menu is expanded", () => {
  const env = createFakeEnv();
  try {
    const menuBtn = env.makeAnchor({ delay: "default", text: "更多操作", hasPopup: true, expanded: false });
    const detach = attachTooltip(menuBtn.anchor);

    menuBtn.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    env.advance(380);
    assert.equal(menuBtn.isVisible(), true);

    // Clicking a popup trigger immediately hides its tooltip
    menuBtn.anchor.dispatch("pointerdown");
    assert.equal(menuBtn.isVisible(), false);

    // While menu is expanded, re-entering does not re-open tooltip
    menuBtn.trigger._expanded = true;
    menuBtn.anchor.dispatch("pointerleave");
    menuBtn.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    env.advance(500);
    assert.equal(menuBtn.isVisible(), false);

    // Closing the menu restores tooltip on next hover
    menuBtn.trigger._expanded = false;
    menuBtn.anchor.dispatch("pointerleave");
    menuBtn.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    env.advance(380);
    assert.equal(menuBtn.isVisible(), true);

    detach();
  } finally {
    env.restore();
  }
});

test("right-click and contextmenu immediately dismiss visible tooltips so context menus are not obscured", () => {
  const env = createFakeEnv();
  try {
    const linkBtn = env.makeAnchor({ delay: "instant", text: "打开网页链接" });
    const detach = attachTooltip(linkBtn.anchor);

    linkBtn.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    assert.equal(linkBtn.isVisible(), true);
    assert.equal(linkBtn.isPopoverOpen(), true);

    linkBtn.anchor.dispatch("pointerdown", { button: 2, target: linkBtn.trigger });
    assert.equal(linkBtn.isVisible(), false);
    assert.equal(linkBtn.isPopoverOpen(), false);

    // Re-hover shows tooltip again, then contextmenu (e.g. macOS Ctrl+Click) hides it
    linkBtn.anchor.dispatch("pointerleave");
    linkBtn.anchor.dispatch("pointerenter", { pointerType: "mouse" });
    assert.equal(linkBtn.isVisible(), true);

    linkBtn.anchor.dispatch("contextmenu", { target: linkBtn.trigger });
    assert.equal(linkBtn.isVisible(), false);
    assert.equal(linkBtn.isPopoverOpen(), false);

    detach();
  } finally {
    env.restore();
  }
});
