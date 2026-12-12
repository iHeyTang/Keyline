import test from "node:test";
import assert from "node:assert/strict";
import {
  annotationsSignature,
  applyMosaicBlock,
  clampUnit,
  computeArrowGeometry,
  computeMosaicBlockSize,
  isMeaningfulAnnotation,
  normalizeUnitBox,
} from "./screenshot-annotations.ts";

test("clampUnit and normalizeUnitBox clamp out-of-bounds reverse drags cleanly", () => {
  assert.equal(clampUnit(-0.5), 0);
  assert.equal(clampUnit(1.5), 1);
  assert.equal(clampUnit(Number.NaN), 0);

  const box = normalizeUnitBox(0.8, 0.9, -0.2, 0.1);
  assert.equal(box.x, 0);
  assert.equal(box.y, 0.1);
  assert.ok(Math.abs(box.w - 0.8) < 1e-6);
  assert.ok(Math.abs(box.h - 0.8) < 1e-6);
});

test("isMeaningfulAnnotation filters tiny accidental clicks while keeping valid shapes", () => {
  assert.equal(
    isMeaningfulAnnotation({ id: "1", kind: "rect", x: 0.1, y: 0.1, w: 0.005, h: 0.005, color: "#ef4444" }, 400, 300),
    false,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "2", kind: "rect", x: 0.1, y: 0.1, w: 0.1, h: 0.1, color: "#ef4444" }, 400, 300),
    true,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "3", kind: "arrow", x1: 0.2, y1: 0.2, x2: 0.205, y2: 0.205, color: "#ef4444" }, 400, 300),
    false,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "4", kind: "arrow", x1: 0.2, y1: 0.2, x2: 0.3, y2: 0.2, color: "#ef4444" }, 400, 300),
    true,
  );
});

test("computeArrowGeometry produces symmetric head wings perpendicular to the shaft", () => {
  const geom = computeArrowGeometry(0, 50, 100, 50, 20, 16);
  assert.equal(geom.tipX, 100);
  assert.equal(geom.tipY, 50);
  assert.equal(geom.leftX, 80);
  assert.equal(geom.rightX, 80);
  assert.ok(geom.leftY > 50);
  assert.ok(geom.rightY < 50);
  assert.ok(Math.abs((geom.leftY - 50) + (geom.rightY - 50)) < 1e-6);
});

test("applyMosaicBlock irreversibly averages pixel blocks only inside the target region", () => {
  // 4x4 RGBA image: top-left 2x2 has alternating 0 and 200 red pixels; bottom-right 2x2 has red=42.
  const w = 4;
  const h = 4;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      if (x < 2 && y < 2) {
        rgba[idx] = (x + y) % 2 === 0 ? 0 : 200;
        rgba[idx + 1] = 100;
        rgba[idx + 2] = 50;
        rgba[idx + 3] = 255;
      } else {
        rgba[idx] = 42;
        rgba[idx + 1] = 84;
        rgba[idx + 2] = 126;
        rgba[idx + 3] = 255;
      }
    }
  }

  applyMosaicBlock(rgba, w, h, 0, 0, 2, 2, 2);

  // Every pixel in top-left 2x2 must now be averaged to R=100, G=100, B=50, A=255.
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 2; x++) {
      const idx = (y * w + x) * 4;
      assert.equal(rgba[idx], 100);
      assert.equal(rgba[idx + 1], 100);
      assert.equal(rgba[idx + 2], 50);
      assert.equal(rgba[idx + 3], 255);
    }
  }

  // Pixels outside the mosaic region remain untouched.
  const untouched = (3 * w + 3) * 4;
  assert.equal(rgba[untouched], 42);
  assert.equal(rgba[untouched + 1], 84);
  assert.equal(rgba[untouched + 2], 126);
});

test("computeMosaicBlockSize and annotationsSignature behave predictably", () => {
  assert.ok(computeMosaicBlockSize(100, 100) >= 10);
  assert.ok(computeMosaicBlockSize(4000, 3000) <= 28);
  assert.equal(annotationsSignature([]), "");
  const sig = annotationsSignature([
    { id: "a", kind: "mosaic", x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
    { id: "b", kind: "rect", x: 0.2, y: 0.3, w: 0.1, h: 0.1, color: "#ef4444" },
  ]);
  assert.ok(sig.includes("m:0.1000,0.2000,0.3000,0.4000"));
  assert.ok(sig.includes("r:0.2000,0.3000,0.1000,0.1000,#ef4444"));
});
