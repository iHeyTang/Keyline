import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { browserActions, dispatchImageArea, matchesDispatch } from "./browser-dispatch.ts";
import { getLinkPreferences, setSiteDispatchEnabled, setSiteLinkBrowser } from "./browser-link-preferences.ts";

const probe = readFileSync(new URL("../../src-tauri/src/browser/dispatch-target.js", import.meta.url), "utf8");
const url = "https://canvas.example/editor?id=1#target";
function hit(tag, selection = "", secret = false) {
  const element = {
    id: "anchor", localName: tag, closest: () => false, innerText: "visible", outerHTML: "secret",
    getBoundingClientRect: () => ({ x: -10, y: 25, left: -10, right: 80, top: 25, bottom: 120, width: 90, height: 95 }),
  };
  const document = {
    activeElement: { matches: (q) => secret && q.includes("password") },
    elementFromPoint(x, y) {
      assert.equal(x, 100);
      assert.equal(y, 40);
      return element;
    },
  };
  // No document or window event API is exposed. A gesture probe must be read-only.
  const window = { innerWidth: 200, innerHeight: 100, getSelection: () => selection };
  const result = vm.runInNewContext(probe + "(0.5,0.4)", { document, window, location: { href: url } });
  return JSON.parse(JSON.stringify(result));
}

test("the gesture point targets the element before the cursor moves to the menu", () => {
  const page = hit("button");
  assert.equal(page.element.tagName, "button");
  assert.equal(page.element.cssSelector, "button:nth-of-type(1)");
  assert.equal(page.element.textPreview, "visible");
  assert.ok(!JSON.stringify(page).includes("secret"));
  assert.equal(hit("input", "confidential", true).selection, undefined);
  assert.equal(hit("article", "  selected  ").selection, "selected");
});

test("the menu prioritizes selection or visible images and lets canvases use capture without picking a DOM node", () => {
  const actions = (page) => browserActions({ ...page, canReferenceElement: !!page.element }, !!page.selection)
    .map((row) => row.action);
  assert.deepEqual(actions(hit("canvas")), ["capture", "quote", "bookmark", "disable"]);
  assert.deepEqual(actions(hit("iframe")), actions(hit("canvas")));
  assert.equal(actions(hit("p"))[0], "element");
  assert.deepEqual(actions(hit("img")), ["image", "element", "capture", "quote", "bookmark", "disable"]);
  assert.equal(actions(hit("img", "text"))[0], "quote");
  assert.deepEqual(dispatchImageArea(hit("img").image), { start: { x: 0, y: 0.25 }, end: { x: 0.4, y: 1 } });
  assert.equal(dispatchImageArea({ top: 1, bottom: 0, left: 0, right: 1 }), undefined);
  assert.equal(dispatchImageArea({ top: 0, bottom: 1, left: -1, right: 1 }), undefined);
});

test("an old menu cannot target a new page, another tab at the same URL, or a closed view", () => {
  const request = { tabId: "source", url, action: "capture" };
  assert.equal(matchesDispatch(request, request), true);
  assert.equal(matchesDispatch({ ...request, url: url + "2" }, request), false);
  assert.equal(matchesDispatch({ ...request, tabId: "other" }, request), false);
  assert.equal(matchesDispatch(undefined, request), false);
});

test("per-site gesture exclusions survive browser preferences and can be undone independently", (t) => {
  let data;
  const old = globalThis.window;
  t.after(() => { if (old) globalThis.window = old; else delete globalThis.window; });
  globalThis.window = Object.assign(new EventTarget(), { localStorage: {
    getItem: () => data, setItem: (_, next) => { data = next; },
  } });
  setSiteDispatchEnabled(url, false);
  setSiteLinkBrowser(url, "system");
  assert.deepEqual(getLinkPreferences().dispatchDisabled, ["canvas.example"]);
  assert.doesNotMatch(data, /editor|target/);
  assert.equal(setSiteDispatchEnabled("file:///bad", false), false);
  setSiteDispatchEnabled("canvas.example", true);
  assert.deepEqual(getLinkPreferences().dispatchDisabled, []);
  assert.equal(getLinkPreferences().sites["canvas.example"], "system");
});
