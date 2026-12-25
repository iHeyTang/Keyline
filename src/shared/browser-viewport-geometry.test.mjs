import assert from "node:assert/strict";
import test from "node:test";
import {
  hasRunningAncestorGeometryAnimation,
  isGeometryTransitionProperty,
  observeBrowserViewportGeometry,
  sameRoundedViewportRect,
} from "./browser-viewport-geometry.ts";

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of [...set]) {
        fn({ type, ...event });
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
    totalListenerCount() {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
  };
}

function createFakeDom(initialRect) {
  let rect = { ...initialRect };
  const docTarget = createEventTarget();
  const winTarget = createEventTarget();
  const vvTarget = createEventTarget();

  const doc = {
    ...docTarget,
    defaultView: null,
  };
  const win = {
    ...winTarget,
    visualViewport: vvTarget,
  };
  doc.defaultView = win;

  const makeEl = (name, parent = null) => {
    let animations = [];
    const children = [];
    const el = {
      name,
      parentElement: parent,
      ownerDocument: doc,
      getBoundingClientRect: () => ({ ...rect }),
      getAnimations: () => animations,
      setAnimations(next) {
        animations = next;
      },
      contains(other) {
        let curr = other;
        while (curr) {
          if (curr === el) return true;
          curr = curr.parentElement ?? null;
        }
        return false;
      },
      _children: children,
    };
    if (parent) parent._children.push(el);
    return el;
  };

  const body = makeEl("body", null);
  const drawer = makeEl("pp-ws-drawer", body);
  const sidebar = makeEl("pp-ws-sidebar", drawer);
  const viewport = makeEl("eb-viewport", sidebar);
  const chatScroll = makeEl("pp-chat-scroll", body);

  return {
    doc,
    win,
    vvTarget,
    body,
    drawer,
    sidebar,
    viewport,
    chatScroll,
    setRect(next) {
      rect = { ...next };
    },
    getRect() {
      return { ...rect };
    },
  };
}

function createFakeClockAndRaf() {
  let time = 0;
  let nextId = 1;
  const pending = new Map();

  return {
    now: () => time,
    advance(ms) {
      time += ms;
    },
    requestFrame(cb) {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      pending.delete(id);
    },
    pendingCount() {
      return pending.size;
    },
    flushFrame(stepMs = 16) {
      time += stepMs;
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, cb] of entries) {
        cb();
      }
      return entries.length;
    },
  };
}

test("isGeometryTransitionProperty ignores paint-only properties and keeps layout/transform properties", () => {
  assert.equal(isGeometryTransitionProperty("width"), true);
  assert.equal(isGeometryTransitionProperty("transform"), true);
  assert.equal(isGeometryTransitionProperty("left"), true);
  assert.equal(isGeometryTransitionProperty("margin-left"), true);
  assert.equal(isGeometryTransitionProperty(""), true);
  assert.equal(isGeometryTransitionProperty(null), true);

  assert.equal(isGeometryTransitionProperty("opacity"), false);
  assert.equal(isGeometryTransitionProperty("background-color"), false);
  assert.equal(isGeometryTransitionProperty("border-color"), false);
  assert.equal(isGeometryTransitionProperty("box-shadow"), false);
  assert.equal(isGeometryTransitionProperty("visibility"), false);
});

test("sameRoundedViewportRect matches browser-viewport integer rounding", () => {
  assert.equal(
    sameRoundedViewportRect(
      { left: 100.2, top: 42.4, width: 500.1, height: 700.4 },
      { left: 100.4, top: 42.1, width: 500.3, height: 700.2 },
    ),
    true,
  );
  assert.equal(
    sameRoundedViewportRect(
      { left: 100.2, top: 42.4, width: 500.1, height: 700.4 },
      { left: 101.2, top: 42.4, width: 500.1, height: 700.4 },
    ),
    false,
  );
});

test("hasRunningAncestorGeometryAnimation detects finite ancestor geometry transitions and ignores opacity/infinite", () => {
  const dom = createFakeDom({ left: 1734, top: 108, width: 574, height: 952 });
  assert.equal(hasRunningAncestorGeometryAnimation(dom.viewport), false);

  dom.drawer.setAnimations([
    { playState: "running", transitionProperty: "opacity" },
    { playState: "running", effect: { getTiming: () => ({ iterations: Number.POSITIVE_INFINITY }) } },
  ]);
  assert.equal(hasRunningAncestorGeometryAnimation(dom.viewport), false);

  dom.drawer.setAnimations([
    { playState: "running", transitionProperty: "width" },
  ]);
  assert.equal(hasRunningAncestorGeometryAnimation(dom.viewport), true);

  dom.drawer.setAnimations([
    { playState: "finished", transitionProperty: "width" },
  ]);
  assert.equal(hasRunningAncestorGeometryAnimation(dom.viewport), false);

  // Keyframe animation (no transitionProperty, e.g. pp-ws-fullscreen-in)
  dom.sidebar.setAnimations([
    { playState: "running", effect: { getTiming: () => ({ iterations: 1 }) } },
  ]);
  assert.equal(hasRunningAncestorGeometryAnimation(dom.viewport), true);
});

test("tracks drawer width opening transition where viewport width stays fixed while left slides from offscreen to settled", () => {
  // Simulates .pp-ws-drawer animating width 0 -> 580px while .pp-ws-sidebar keeps min-width: 580px.
  // At mount, the viewport starts completely offscreen to the right (x=1734) and slides to x=1154.
  const dom = createFakeDom({ left: 1734, top: 108, width: 574, height: 952 });
  const clock = createFakeClockAndRaf();
  const observed = [];
  let roCallback = null;

  class FakeResizeObserver {
    constructor(cb) {
      roCallback = cb;
    }
    observe(target) {
      observed.push(target);
    }
    disconnect() {
      observed.length = 0;
    }
  }

  // Transition is already running in the same commit as mount (before listeners attached).
  dom.drawer.setAnimations([{ playState: "running", transitionProperty: "width" }]);

  const syncedLefts = [];
  const handle = observeBrowserViewportGeometry(
    dom.viewport,
    () => syncedLefts.push(dom.getRect().left),
    {
      now: clock.now,
      requestFrame: clock.requestFrame,
      cancelFrame: clock.cancelFrame,
      ResizeObserverCtor: FakeResizeObserver,
    },
  );

  // Observes viewport AND ancestor drawer/sidebar/body.
  assert.ok(observed.includes(dom.viewport));
  assert.ok(observed.includes(dom.drawer));
  assert.ok(observed.includes(dom.sidebar));

  // Frame 1: transition hasn't moved left yet (still offscreen white screen!) -> must keep tracking.
  clock.flushFrame(16);
  assert.equal(syncedLefts.at(-1), 1734);
  assert.equal(clock.pendingCount(), 1);

  // Frame 2: halfway open (the classic half-rendered state).
  dom.setRect({ left: 1434, top: 108, width: 574, height: 952 });
  roCallback();
  clock.flushFrame(16);
  assert.equal(syncedLefts.at(-1), 1434);
  assert.equal(clock.pendingCount(), 1);

  // Frame 3..N: reaches final settled position and transition ends.
  dom.setRect({ left: 1154, top: 108, width: 574, height: 952 });
  dom.drawer.setAnimations([]);
  dom.doc.dispatch("transitionend", { target: dom.drawer, propertyName: "width" });
  assert.equal(syncedLefts.at(-1), 1154);

  // Settle frames complete and rAF pump stops completely (zero idle work).
  clock.flushFrame(16);
  clock.flushFrame(16);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(syncedLefts.at(-1), 1154);

  handle.disconnect();
  assert.equal(dom.doc.totalListenerCount(), 0);
  assert.equal(dom.win.totalListenerCount(), 0);
  assert.equal(dom.vvTarget.totalListenerCount(), 0);
});

test("tracks CSS transform keyframe animation (pp-ws-fullscreen-in) without ResizeObserver firing", () => {
  const dom = createFakeDom({ left: 12, top: 42, width: 1200, height: 900 });
  const clock = createFakeClockAndRaf();
  const syncedLefts = [];

  const handle = observeBrowserViewportGeometry(
    dom.viewport,
    () => syncedLefts.push(dom.getRect().left),
    {
      now: clock.now,
      requestFrame: clock.requestFrame,
      cancelFrame: clock.cancelFrame,
      ResizeObserverCtor: class {
        observe() {}
        disconnect() {}
      },
    },
  );

  // Let initial static settle finish first.
  clock.flushFrame(16);
  clock.flushFrame(16);
  assert.equal(clock.pendingCount(), 0);

  // Fullscreen animation begins later via transform translateX(12px -> 0).
  dom.sidebar.setAnimations([{ playState: "running", effect: { getTiming: () => ({ iterations: 1 }) } }]);
  dom.doc.dispatch("animationstart", { target: dom.sidebar });
  assert.equal(clock.pendingCount(), 1);

  dom.setRect({ left: 4, top: 42, width: 1200, height: 900 });
  clock.flushFrame(16);
  assert.equal(syncedLefts.at(-1), 4);

  dom.setRect({ left: 0, top: 42, width: 1200, height: 900 });
  dom.sidebar.setAnimations([]);
  dom.doc.dispatch("animationend", { target: dom.sidebar });
  assert.equal(syncedLefts.at(-1), 0);

  clock.flushFrame(16);
  assert.equal(clock.pendingCount(), 0);
  handle.disconnect();
});

test("ignores unrelated sibling scroll and paint-only transitions, and caps stalled animations", () => {
  const dom = createFakeDom({ left: 900, top: 80, width: 500, height: 800 });
  const clock = createFakeClockAndRaf();
  let syncCalls = 0;

  const handle = observeBrowserViewportGeometry(
    dom.viewport,
    () => { syncCalls += 1; },
    {
      maxBurstMs: 100,
      now: clock.now,
      requestFrame: clock.requestFrame,
      cancelFrame: clock.cancelFrame,
      ResizeObserverCtor: class {
        observe() {}
        disconnect() {}
      },
    },
  );

  // Drain initial 2 settle frames.
  clock.flushFrame(16);
  clock.flushFrame(16);
  assert.equal(clock.pendingCount(), 0);
  const baselineCalls = syncCalls;

  // Scrolling an unrelated chat pane must not schedule any sync work.
  dom.doc.dispatch("scroll", { target: dom.chatScroll });
  assert.equal(clock.pendingCount(), 0);
  assert.equal(syncCalls, baselineCalls);

  // Paint-only opacity transition on drawer must not wake the pump.
  dom.doc.dispatch("transitionstart", { target: dom.drawer, propertyName: "opacity" });
  assert.equal(clock.pendingCount(), 0);
  assert.equal(syncCalls, baselineCalls);

  // Ancestor scroll DOES trigger a follow-up sync.
  dom.doc.dispatch("scroll", { target: dom.body });
  assert.equal(clock.pendingCount(), 1);
  clock.flushFrame(16);
  assert.equal(syncCalls, baselineCalls + 1);
  assert.equal(clock.pendingCount(), 0);

  // A stalled animation that never moves the rect stops cleanly after maxBurstMs.
  dom.drawer.setAnimations([{ playState: "running", transitionProperty: "width" }]);
  dom.doc.dispatch("transitionstart", { target: dom.drawer, propertyName: "width" });
  let ticks = 0;
  while (clock.pendingCount() > 0 && ticks < 20) {
    clock.flushFrame(25);
    ticks += 1;
  }
  assert.equal(clock.pendingCount(), 0);
  assert.ok(ticks < 10, `expected stalled animation pump to stop quickly, ran ${ticks} ticks`);

  handle.disconnect();
});
