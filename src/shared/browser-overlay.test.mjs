import assert from "node:assert/strict";
import test from "node:test";
import {
  hasOverlappingBrowserOverlayFromNodes,
  isTrueModalOverlay,
  rectsIntersect,
} from "./browser-overlay.ts";

function makeRect(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function makeNode({
  tagName = "DIV",
  role = null,
  ariaModal = null,
  rect = makeRect(0, 0, 200, 160),
  offsetParent = {},
  position = "fixed",
}) {
  return {
    tagName,
    offsetParent,
    _position: position,
    getAttribute(name) {
      if (name === "role") return role;
      if (name === "aria-modal") return ariaModal;
      return null;
    },
    getBoundingClientRect() {
      return rect;
    },
  };
}

const getPos = (el) => el._position;

test("rectsIntersect handles separated, touching, overlapping, and empty rects", () => {
  const vp = makeRect(600, 80, 500, 620);
  assert.equal(rectsIntersect(makeRect(20, 400, 260, 220), vp), false);
  // Edge-touching does not overlap.
  assert.equal(rectsIntersect(makeRect(340, 120, 260, 180), vp), false);
  // Overlapping by 1px intersects.
  assert.equal(rectsIntersect(makeRect(341, 120, 260, 180), vp), true);
  // Empty rects never intersect.
  assert.equal(rectsIntersect(makeRect(700, 200, 0, 100), vp), false);
});

test("non-modal popovers outside the browser viewport do not occlude it", () => {
  const vp = makeRect(640, 88, 560, 640);
  const accountPopover = makeNode({
    role: "dialog",
    rect: makeRect(16, 480, 280, 220),
  });
  const turnDetailsPopover = makeNode({
    role: "dialog",
    rect: makeRect(260, 220, 320, 260),
  });
  const orgMenu = makeNode({
    role: "menu",
    rect: makeRect(12, 48, 250, 300),
  });
  assert.equal(
    hasOverlappingBrowserOverlayFromNodes([accountPopover, turnDetailsPopover, orgMenu], vp, getPos),
    false,
  );
});

test("non-modal popovers intersecting the browser viewport do occlude it", () => {
  const vp = makeRect(640, 88, 560, 640);
  const overlappingPopover = makeNode({
    role: "dialog",
    rect: makeRect(520, 120, 220, 180),
  });
  assert.equal(
    hasOverlappingBrowserOverlayFromNodes([overlappingPopover], vp, getPos),
    true,
  );

  // Full-screen spotlight tour with role="dialog" aria-modal="false" intersects the viewport.
  const tourOverlay = makeNode({
    role: "dialog",
    ariaModal: "false",
    rect: makeRect(0, 0, 1280, 800),
  });
  assert.equal(
    hasOverlappingBrowserOverlayFromNodes([tourOverlay], vp, getPos),
    true,
  );
});

test("true modal dialogs always occlude even if centered box does not touch a side viewport", () => {
  const vp = makeRect(900, 88, 420, 640);
  const cmdPalette = makeNode({
    role: "dialog",
    ariaModal: "true",
    rect: makeRect(320, 140, 520, 380),
  });
  assert.equal(isTrueModalOverlay(cmdPalette), true);
  assert.equal(hasOverlappingBrowserOverlayFromNodes([cmdPalette], vp, getPos), true);

  const nativeDialog = makeNode({
    tagName: "DIALOG",
    rect: makeRect(200, 200, 300, 200),
    offsetParent: null,
    position: "static",
  });
  assert.equal(isTrueModalOverlay(nativeDialog), true);
  assert.equal(hasOverlappingBrowserOverlayFromNodes([nativeDialog], vp, getPos), true);

  const alertDialog = makeNode({
    role: "alertdialog",
    rect: makeRect(200, 200, 300, 200),
  });
  assert.equal(hasOverlappingBrowserOverlayFromNodes([alertDialog], vp, getPos), true);
});

test("hidden or tiny overlay nodes are ignored", () => {
  const vp = makeRect(640, 88, 560, 640);
  const hiddenPopover = makeNode({
    role: "dialog",
    rect: makeRect(700, 120, 240, 200),
    offsetParent: null,
    position: "absolute",
  });
  const collapsedModal = makeNode({
    role: "dialog",
    ariaModal: "true",
    rect: makeRect(700, 120, 4, 4),
  });
  assert.equal(
    hasOverlappingBrowserOverlayFromNodes([hiddenPopover, collapsedModal], vp, getPos),
    false,
  );
});
