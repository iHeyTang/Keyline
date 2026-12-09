import test from "node:test";
import assert from "node:assert/strict";
import { mapViewBoxRectToPercent, parseViewBox } from "./mofli-renderer.ts";

test("parseViewBox parses valid space- or comma-separated viewBox values and falls back safely", () => {
  assert.deepEqual(parseViewBox("-158 -158 316 316"), {
    x: -158,
    y: -158,
    width: 316,
    height: 316,
  });
  assert.deepEqual(parseViewBox("0, 0, 320, 320"), {
    x: 0,
    y: 0,
    width: 320,
    height: 320,
  });
  assert.deepEqual(parseViewBox(null), {
    x: 0,
    y: 0,
    width: 320,
    height: 320,
  });
  assert.deepEqual(parseViewBox("invalid"), {
    x: 0,
    y: 0,
    width: 320,
    height: 320,
  });
});

test("mapViewBoxRectToPercent maps exact viewBox match to 0/0/100%/100%", () => {
  const vb = { x: -158, y: -158, width: 316, height: 316 };
  const pct = mapViewBoxRectToPercent(vb, vb, 92, 92);
  assert.equal(pct.left, 0);
  assert.equal(pct.top, 0);
  assert.equal(pct.width, 100);
  assert.equal(pct.height, 100);
});

test("mapViewBoxRectToPercent maps expanded ear/horn surface box cleanly outside viewBox bounds", () => {
  const vb = { x: -158, y: -158, width: 316, height: 316 };
  const expanded = { x: -178, y: -178, width: 356, height: 356 };
  const pctMeasured = mapViewBoxRectToPercent(expanded, vb, 92, 92);
  const pctFallback = mapViewBoxRectToPercent(expanded, vb, 0, 0);

  assert.ok(Math.abs(pctMeasured.left - ((-20 / 316) * 100)) < 1e-9);
  assert.ok(Math.abs(pctMeasured.top - ((-20 / 316) * 100)) < 1e-9);
  assert.ok(Math.abs(pctMeasured.width - ((356 / 316) * 100)) < 1e-9);
  assert.ok(Math.abs(pctMeasured.height - ((356 / 316) * 100)) < 1e-9);

  // Pre-layout fallback (0x0) produces identical percentages for square viewBoxes
  assert.deepEqual(pctFallback, pctMeasured);
});

test("mapViewBoxRectToPercent respects SVG xMidYMid meet letterboxing inside non-square containers", () => {
  const vb = { x: -100, y: -100, width: 200, height: 200 };
  // Container is 400px wide x 200px tall -> SVG content occupies centered 200x200 box (x: 100..300)
  const pct = mapViewBoxRectToPercent(vb, vb, 400, 200);
  assert.equal(pct.left, 25);
  assert.equal(pct.top, 0);
  assert.equal(pct.width, 50);
  assert.equal(pct.height, 100);
});
