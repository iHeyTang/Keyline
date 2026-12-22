import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import {
  claimBrowserViewport,
  ownsBrowserViewport,
  releaseBrowserViewport,
  syncBrowserViewport,
} from "./browser-viewport.ts";

test("the selected agent page survives overlays and all-tabs mode without sharing hidden context", async (t) => {
  const reports = [];
  const bounds = [];
  const previous = globalThis.window;
  globalThis.window = { __TAURI_INTERNALS__: {
    async invoke(command, args) {
      if (command === "agent_workspace_rpc" && args.method === "browser_visible_tab") reports.push(args.args);
      if (command === "browser_viewport_sync") bounds.push(args);
    },
  } };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  const first = Symbol("first");
  const second = Symbol("second");
  const tab = { tabId: "agent", inConversation: true };
  const frame = { x: 0, y: 0, width: 900, height: 700, visible: true, activeTabId: tab.tabId, selectedAgentTab: tab };
  const covered = { ...frame, visible: false, activeTabId: null };

  claimBrowserViewport(first);
  syncBrowserViewport(first, frame);
  syncBrowserViewport(first, { ...frame, width: 600 });
  syncBrowserViewport(first, covered);
  await settle();
  assert.equal(ownsBrowserViewport(first), false);
  assert.equal(bounds.at(-1).activeTabId, null);
  assert.deepEqual(reports, [{ tabId: "agent", occluded: false }, { tabId: "agent", occluded: true }]);

  // The page can still be on screen with "All tabs" selected in a different conversation.
  syncBrowserViewport(first, { ...frame, selectedAgentTab: { ...tab, inConversation: false } });
  assert.equal(ownsBrowserViewport(first), true);
  assert.equal(reports.length, 2);
  syncBrowserViewport(first, frame);
  await settle();
  assert.deepEqual(reports[2], { tabId: "agent", occluded: false });

  // A user page releases the protected tab. A stale sidebar must not clear its successor.
  syncBrowserViewport(first, { ...frame, activeTabId: "manual", selectedAgentTab: null });
  claimBrowserViewport(second);
  syncBrowserViewport(second, frame);
  syncBrowserViewport(second, { ...covered, selectedAgentTab: { ...tab, tabId: "other" } });
  releaseBrowserViewport(first);
  syncBrowserViewport(first, frame);
  assert.deepEqual(reports.slice(3), [{ tabId: null, occluded: false }]);
  await settle();
  assert.deepEqual(reports.slice(4), [{ tabId: "other", occluded: true }]);
  releaseBrowserViewport(second);
  await settle();
  assert.deepEqual(reports[5], { tabId: null, occluded: false });
});
