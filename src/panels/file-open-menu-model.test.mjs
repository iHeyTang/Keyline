import assert from "node:assert/strict";
import test from "node:test";
import {
  computePopoverPosition,
  extensionOpenAppsCacheKey,
  getNextMenuFocusIndex,
  normalizeOpenAppsResponse,
  openAppsCacheKey,
  resolvePrimaryActionMode,
} from "./file-open-menu-model.ts";

test("openAppsCacheKey normalizes extension and mime while preserving workspace specificity", () => {
  assert.equal(openAppsCacheKey("Report.PDF", "application/pdf; charset=utf-8"), "ext:pdf|mime:application/pdf");
  assert.equal(openAppsCacheKey("Notes.TXT", "application/octet-stream"), "ext:txt|mime:_");
  assert.equal(extensionOpenAppsCacheKey("Report.PDF", "application/pdf"), "ext:pdf|mime:application/pdf");

  const wsKey = openAppsCacheKey("Report.PDF", "application/pdf", {
    scope: "local",
    rootKey: "local",
    rootPath: "/tmp/demo",
    relativePath: "sub/Report.PDF",
  });
  assert.match(wsKey, /^ws\|local\|/);
  assert.notEqual(wsKey, openAppsCacheKey("Report.PDF", "application/pdf"));

  const orgA = openAppsCacheKey("Report.PDF", "application/pdf", {
    scope: "org",
    orgId: "org-a",
    relativePath: "shared/Report.PDF",
  });
  const orgB = openAppsCacheKey("Report.PDF", "application/pdf", {
    scope: "org",
    orgId: "org-b",
    relativePath: "shared/Report.PDF",
  });
  assert.notEqual(orgA, orgB);
});

test("normalizeOpenAppsResponse deduplicates apps, validates icon data urls, and pins default first", () => {
  const result = normalizeOpenAppsResponse({
    fileManagerIcon: "data:image/png;base64,finder",
    apps: [
      { id: "/Applications/Word.app", name: "Microsoft Word", icon: "data:image/png;base64,word", isDefault: false },
      { id: "/System/Applications/Preview.app", name: "Preview", icon: "data:image/png;base64,prev", isDefault: true },
      { id: "/applications/word.app", name: "Microsoft Word Duplicate", icon: "javascript:alert(1)", isDefault: false },
      { id: "/System/Applications/Books.app", name: "Books", icon: "https://evil.example/icon.png", isDefault: false },
      { id: "", name: "Invalid" },
    ],
  });

  assert.equal(result.fileManagerIcon, "data:image/png;base64,finder");
  assert.equal(result.apps.length, 3);
  assert.equal(result.apps[0]?.name, "Preview");
  assert.equal(result.apps[0]?.isDefault, true);
  assert.equal(result.apps[1]?.name, "Microsoft Word");
  assert.equal(result.apps[2]?.name, "Books");
  assert.equal(result.apps[2]?.icon, null);
});

test("normalizeOpenAppsResponse handles invalid payloads gracefully", () => {
  assert.deepEqual(normalizeOpenAppsResponse(null), { apps: [], fileManagerIcon: null });
  assert.deepEqual(normalizeOpenAppsResponse({ apps: "bad", fileManagerIcon: "http://nope" }), {
    apps: [],
    fileManagerIcon: null,
  });
});

test("resolvePrimaryActionMode picks system, preview, or save safely", () => {
  assert.equal(
    resolvePrimaryActionMode({
      canOpenExternally: true,
      isDesktop: true,
      hasOpenDefault: true,
      hasPreviewFallback: true,
      hasSaveCopy: true,
    }),
    "system",
  );
  assert.equal(
    resolvePrimaryActionMode({
      canOpenExternally: false,
      isDesktop: true,
      hasOpenDefault: true,
      hasPreviewFallback: true,
      hasSaveCopy: true,
    }),
    "preview",
  );
  assert.equal(
    resolvePrimaryActionMode({
      canOpenExternally: true,
      isDesktop: false,
      hasOpenDefault: true,
      hasPreviewFallback: false,
      hasSaveCopy: true,
    }),
    "save",
  );
});

test("computePopoverPosition prefers placing above when room exists and flips below near top edge", () => {
  const above = computePopoverPosition(
    { top: 500, bottom: 528, left: 620, right: 700, width: 80, height: 28 },
    { width: 224, height: 240 },
    { width: 960, height: 700 },
  );
  assert.equal(above.placement, "up");
  assert.equal(above.top, 500 - 8 - 240);
  assert.equal(above.left, 700 - 224);

  const below = computePopoverPosition(
    { top: 24, bottom: 52, left: 100, right: 180, width: 80, height: 28 },
    { width: 224, height: 240 },
    { width: 960, height: 700 },
  );
  assert.equal(below.placement, "down");
  assert.equal(below.top, 52 + 8);
  // Clamped to left margin when anchor.right - width would go negative
  assert.equal(below.left, 10);
});

test("getNextMenuFocusIndex cycles keyboard navigation cleanly", () => {
  assert.equal(getNextMenuFocusIndex(-1, "ArrowDown", 4), 0);
  assert.equal(getNextMenuFocusIndex(3, "ArrowDown", 4), 0);
  assert.equal(getNextMenuFocusIndex(0, "ArrowUp", 4), 3);
  assert.equal(getNextMenuFocusIndex(2, "Home", 4), 0);
  assert.equal(getNextMenuFocusIndex(1, "End", 4), 3);
  assert.equal(getNextMenuFocusIndex(0, "ArrowDown", 0), -1);
});
