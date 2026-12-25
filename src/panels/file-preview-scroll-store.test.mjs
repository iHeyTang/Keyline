import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  BoundedLruStore,
  FILE_SCROLL_STATE_MAX_ENTRIES,
  FILE_VIEW_STATE_MAX_ENTRIES,
  buildFilesTabScrollScopeKey,
  clampScrollTarget,
  clearFilePreviewState,
  getFilePreviewStateStats,
  getFileScrollPosition,
  getFileViewerSubState,
  patchFileViewerSubState,
  pruneFilePreviewStateByPrefix,
  pruneFilePreviewStateByTabId,
  saveFileScrollPosition,
} from "./file-preview-scroll-store.ts";

test("BoundedLruStore enforces strict max capacity and evicts least-recently-used entries", () => {
  const store = new BoundedLruStore(3);
  store.set("a", { scrollTop: 100, scrollLeft: 0 });
  store.set("b", { scrollTop: 200, scrollLeft: 0 });
  store.set("c", { scrollTop: 300, scrollLeft: 0 });
  assert.equal(store.size, 3);

  // Accessing 'a' promotes it to most-recently-used; inserting 'd' must evict 'b'
  assert.deepEqual(store.get("a"), { scrollTop: 100, scrollLeft: 0 });
  store.set("d", { scrollTop: 400, scrollLeft: 0 });
  assert.equal(store.size, 3);
  assert.equal(store.get("b"), undefined);
  assert.deepEqual(store.get("a"), { scrollTop: 100, scrollLeft: 0 });
  assert.deepEqual(store.get("c"), { scrollTop: 300, scrollLeft: 0 });
  assert.deepEqual(store.get("d"), { scrollTop: 400, scrollLeft: 0 });
});

test("global scroll and viewer sub-state caches remain strictly bounded under heavy churn", () => {
  clearFilePreviewState();
  for (let i = 0; i < FILE_SCROLL_STATE_MAX_ENTRIES + 90; i += 1) {
    saveFileScrollPosition(`matter:m1|tab:t1::doc:doc-${i}:read`, { scrollTop: i + 10, scrollLeft: 0 });
  }
  for (let i = 0; i < FILE_VIEW_STATE_MAX_ENTRIES + 60; i += 1) {
    patchFileViewerSubState(`matter:m1|tab:t1::file-${i}`, { sheetIndex: i % 4 });
  }

  const stats = getFilePreviewStateStats();
  assert.equal(stats.scrollEntries, FILE_SCROLL_STATE_MAX_ENTRIES);
  assert.equal(stats.viewEntries, FILE_VIEW_STATE_MAX_ENTRIES);
  assert.equal(stats.maxScrollEntries, FILE_SCROLL_STATE_MAX_ENTRIES);
  assert.equal(stats.maxViewEntries, FILE_VIEW_STATE_MAX_ENTRIES);

  // Oldest entries were evicted while newest entries remain intact
  assert.equal(getFileScrollPosition("matter:m1|tab:t1::doc:doc-0:read"), null);
  assert.deepEqual(
    getFileScrollPosition(`matter:m1|tab:t1::doc:doc-${FILE_SCROLL_STATE_MAX_ENTRIES + 89}:read`),
    { scrollTop: FILE_SCROLL_STATE_MAX_ENTRIES + 99, scrollLeft: 0 },
  );
  clearFilePreviewState();
});

test("saveFileScrollPosition sanitizes coordinates and deletes zero-offset entries to stay lean", () => {
  clearFilePreviewState();
  const key = `${buildFilesTabScrollScopeKey("matter:m1", "tab-1")}::doc:d1:read`;

  saveFileScrollPosition(key, { scrollTop: 420.6, scrollLeft: 18.2 });
  assert.deepEqual(getFileScrollPosition(key), { scrollTop: 421, scrollLeft: 18 });

  // Invalid values do not corrupt existing state
  saveFileScrollPosition(key, { scrollTop: Number.NaN, scrollLeft: 0 });
  assert.deepEqual(getFileScrollPosition(key), { scrollTop: 421, scrollLeft: 18 });

  // Scrolling back to top/left (0, 0) deletes the entry so zero-scroll files consume 0 bytes
  saveFileScrollPosition(key, { scrollTop: 0, scrollLeft: 0 });
  assert.equal(getFileScrollPosition(key), null);
  assert.equal(getFilePreviewStateStats().scrollEntries, 0);

  // Negative overscroll (macOS rubber-banding) clamps to 0 and does not save negative offsets
  saveFileScrollPosition(key, { scrollTop: -12, scrollLeft: -4 });
  assert.equal(getFileScrollPosition(key), null);
  clearFilePreviewState();
});

test("multi-open files tabs stay isolated and closing a tab prunes only its scroll and view state", () => {
  clearFilePreviewState();
  const tab1Scope = buildFilesTabScrollScopeKey("matter:m1", "tab-10");
  const tab2Scope = buildFilesTabScrollScopeKey("matter:m1", "tab-11");
  const otherMatterScope = buildFilesTabScrollScopeKey("matter:m2", "tab-12");

  // Two files tabs open to the exact same doc at different scroll offsets
  saveFileScrollPosition(`${tab1Scope}::doc:handbook:read`, { scrollTop: 320, scrollLeft: 0 });
  saveFileScrollPosition(`${tab2Scope}::doc:handbook:read`, { scrollTop: 940, scrollLeft: 0 });
  saveFileScrollPosition(`${tab1Scope}::list:shared:all`, { scrollTop: 150, scrollLeft: 0 });
  saveFileScrollPosition(`${otherMatterScope}::doc:handbook:read`, { scrollTop: 510, scrollLeft: 0 });

  patchFileViewerSubState(`${tab1Scope}::artifact:xlsx-1`, { sheetIndex: 2 });
  patchFileViewerSubState(`${tab2Scope}::artifact:xlsx-1`, { sheetIndex: 0, jsonViewMode: "raw" });
  patchFileViewerSubState(`${otherMatterScope}::artifact:xlsx-1`, { sheetIndex: 1 });

  assert.deepEqual(getFileScrollPosition(`${tab1Scope}::doc:handbook:read`), { scrollTop: 320, scrollLeft: 0 });
  assert.deepEqual(getFileScrollPosition(`${tab2Scope}::doc:handbook:read`), { scrollTop: 940, scrollLeft: 0 });

  // Closing tab-10 prunes all scroll & viewer entries for tab-10 while preserving tab-11 and matter:m2
  const removed = pruneFilePreviewStateByTabId("tab-10");
  assert.equal(removed, 3);
  assert.equal(getFileScrollPosition(`${tab1Scope}::doc:handbook:read`), null);
  assert.equal(getFileScrollPosition(`${tab1Scope}::list:shared:all`), null);
  assert.equal(getFileViewerSubState(`${tab1Scope}::artifact:xlsx-1`), null);

  assert.deepEqual(getFileScrollPosition(`${tab2Scope}::doc:handbook:read`), { scrollTop: 940, scrollLeft: 0 });
  assert.deepEqual(getFileViewerSubState(`${tab2Scope}::artifact:xlsx-1`), { sheetIndex: 0, jsonViewMode: "raw" });
  assert.deepEqual(getFileScrollPosition(`${otherMatterScope}::doc:handbook:read`), { scrollTop: 510, scrollLeft: 0 });

  // Prefix pruning works for explicit matter scopes as well
  const removedPrefix = pruneFilePreviewStateByPrefix(`${otherMatterScope}::`);
  assert.equal(removedPrefix, 2);
  assert.equal(getFileScrollPosition(`${otherMatterScope}::doc:handbook:read`), null);
  assert.equal(getFileViewerSubState(`${otherMatterScope}::artifact:xlsx-1`), null);

  clearFilePreviewState();
});

test("clampScrollTarget distinguishes reachable positions from async still-growing containers", () => {
  // Content already tall and wide enough
  assert.deepEqual(
    clampScrollTarget(
      { scrollTop: 420, scrollLeft: 80 },
      { scrollHeight: 1600, clientHeight: 600, scrollWidth: 1200, clientWidth: 500 },
    ),
    {
      targetTop: 420,
      targetLeft: 80,
      topReachable: true,
      leftReachable: true,
      maxTop: 1000,
      maxLeft: 700,
    },
  );

  // Content still loading / shorter than saved position -> clamps safely & marks unreachable
  assert.deepEqual(
    clampScrollTarget(
      { scrollTop: 900, scrollLeft: 0 },
      { scrollHeight: 850, clientHeight: 500, scrollWidth: 500, clientWidth: 500 },
    ),
    {
      targetTop: 350,
      targetLeft: 0,
      topReachable: false,
      leftReachable: true,
      maxTop: 350,
      maxLeft: 0,
    },
  );
});

test("viewer sub-state patches merge cleanly and clear when emptied", () => {
  clearFilePreviewState();
  const key = "matter:m1|tab:t1::artifact:a1";
  patchFileViewerSubState(key, { sheetIndex: 2, showSlideNotes: true });
  assert.deepEqual(getFileViewerSubState(key), { sheetIndex: 2, showSlideNotes: true });

  patchFileViewerSubState(key, { htmlViewMode: "source" });
  assert.deepEqual(getFileViewerSubState(key), { sheetIndex: 2, showSlideNotes: true, htmlViewMode: "source" });

  patchFileViewerSubState(key, { sheetIndex: undefined, showSlideNotes: undefined, htmlViewMode: undefined });
  assert.equal(getFileViewerSubState(key), null);
  clearFilePreviewState();
});

test("file viewers, document sidebar, files extension, and tab close paths wire scroll persistence and cleanup", () => {
  const dir = import.meta.dirname;
  const extSrc = fs.readFileSync(path.join(dir, "ConversationFilesExtension.tsx"), "utf8");
  const docSrc = fs.readFileSync(path.join(dir, "DocumentSidebar.tsx"), "utf8");
  const previewSrc = fs.readFileSync(path.join(dir, "AgentArtifactPreview.tsx"), "utf8");
  const richSrc = fs.readFileSync(path.join(dir, "RichFileViewers.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(dir, "MatterXrayView.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(dir, "AgentWorkspaceWindow.tsx"), "utf8");

  assert.match(extSrc, /buildFilesTabScrollScopeKey\(/);
  assert.match(extSrc, /usePersistentScrollPosition(?:<[^>]+>)?\(/);
  assert.match(extSrc, /scrollScopeKey=\{tabScrollScopeKey\}/);
  assert.match(extSrc, /scrollVisible=\{paneVisible\}/);

  assert.match(docSrc, /usePersistentScrollPosition(?:<[^>]+>)?\(/);
  assert.match(docSrc, /scrollScopeKey\?:/);

  assert.match(previewSrc, /usePersistentScrollPosition(?:<[^>]+>)?\(/);
  assert.match(previewSrc, /scrollScopeKey\?:/);
  assert.match(previewSrc, /scrollIdentity/);

  assert.match(richSrc, /usePersistentScrollPosition(?:<[^>]+>)?\(/);
  assert.match(richSrc, /patchFileViewerSubState\(/);

  assert.match(xraySrc, /pruneFilePreviewStateByTabId\(/);
  assert.match(workspaceSrc, /pruneFilePreviewStateByTabId\(/);
  assert.match(workspaceSrc, /clearFilePreviewState\(/);
});
