import assert from "node:assert/strict";
import test from "node:test";
import { bindMobileViewport } from "./mobile/visual-viewport.ts";

function setup(t, withViewport = true) {
  const original = { window: globalThis.window, document: globalThis.document };
  const properties = new Map();
  const style = { setProperty: properties.set.bind(properties), removeProperty: properties.delete.bind(properties) };
  const viewport = Object.assign(new EventTarget(), { height: 678, offsetTop: 0, scale: 1 });
  const frames = new Map();
  let id = 0;
  globalThis.window = Object.assign(new EventTarget(), {
    innerHeight: 678,
    visualViewport: withViewport ? viewport : null,
    requestAnimationFrame: fn => { frames.set(++id, fn); return id; },
    cancelAnimationFrame: key => frames.delete(key),
  });
  globalThis.document = Object.assign(new EventTarget(), { documentElement: { style } });
  const dispose = bindMobileViewport();
  t.after(() => {
    dispose();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return {
    viewport, dispose, properties,
    geometry: () => [properties.get("--m-vv-top"), properties.get("--m-vvh")],
    tick() {
      const queued = [...frames.values()];
      frames.clear();
      queued.forEach(fn => fn());
    },
  };
}

test("iOS keyboard pans after resizing, fixed layers use the full offset and recover on dismissal", t => {
  const { viewport, geometry, tick } = setup(t);
  assert.deepEqual(geometry(), ["0px", "678px"]);
  window.innerHeight = viewport.height = 305;
  viewport.dispatchEvent(new Event("resize"));
  viewport.offsetTop = 373;
  tick();
  assert.deepEqual(geometry(), ["373px", "305px"]);
  viewport.offsetTop = 6.65625;
  viewport.dispatchEvent(new Event("scroll"));
  tick();
  assert.deepEqual(geometry(), ["6.65625px", "305px"]);
  viewport.height = window.innerHeight = 678;
  viewport.offsetTop = 0;
  viewport.dispatchEvent(new Event("resize"));
  tick();
  assert.deepEqual(geometry(), ["0px", "678px"]);
});

test("resizes-content, pinch zoom, hidden pages and leaving mobile mode", t => {
  const { viewport, geometry, dispose, properties, tick } = setup(t);
  window.innerHeight = viewport.height = 320;
  window.dispatchEvent(new Event("resize"));
  tick();
  assert.deepEqual(geometry(), ["0px", "320px"]);
  viewport.offsetTop = 300;
  viewport.dispatchEvent(new Event("scroll"));
  tick();
  assert.deepEqual(geometry(), ["300px", "320px"]);
  Object.assign(viewport, { scale: 2, height: 160, offsetTop: 80 });
  viewport.dispatchEvent(new Event("scroll"));
  tick();
  assert.equal(properties.size, 0);
  Object.assign(viewport, { scale: 1, height: 320, offsetTop: 0 });
  viewport.dispatchEvent(new Event("resize"));
  tick();
  viewport.height = 0;
  viewport.dispatchEvent(new Event("resize"));
  tick();
  assert.deepEqual(geometry(), ["0px", "320px"]);
  viewport.height = 678;
  window.dispatchEvent(new Event("pageshow"));
  assert.deepEqual(geometry(), ["0px", "678px"]);
  dispose();
  viewport.dispatchEvent(new Event("scroll"));
  window.dispatchEvent(new Event("resize"));
  document.dispatchEvent(new Event("focusin"));
  tick();
  assert.equal(properties.size, 0);
});

test("fallback resize reveals the active field within the local scroll container after layout", t => {
  const { geometry, tick } = setup(t, false);
  const scroller = {
    matches: () => false, scrollTop: 0, clientHeight: 180, scrollHeight: 800,
    getBoundingClientRect: () => ({ top: 40, bottom: 220, height: 180 }),
  };
  document.activeElement = {
    matches: () => true, closest: () => scroller,
    getBoundingClientRect: () => ({ top: 320 - scroller.scrollTop, bottom: 360 - scroller.scrollTop, height: 40 }),
  };
  window.innerHeight = 260;
  window.dispatchEvent(new Event("resize"));
  tick();
  assert.deepEqual(geometry(), ["0px", "260px"]);
  scroller.scrollTop = 450; // A stream pinned to its latest message after resizing.
  tick();
  assert.equal(scroller.scrollTop, 268);
  scroller.scrollTop = 0;
  document.dispatchEvent(new Event("focusin"));
  tick();
  tick();
  assert.equal(scroller.scrollTop, 152);
});
