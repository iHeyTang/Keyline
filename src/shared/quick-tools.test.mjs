import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CURATED_DEFAULT_TOOL_IDS,
  evaluateDateOrTimezone,
  evaluateLocalEncoding,
  evaluateUnitConversion,
  inspectClipboardPreview,
} from "./quick-tools.ts";

describe("quick-tools 0-token local utilities and legacy cleanup", () => {
  it("only includes active built-in A2UI tools in curated defaults", () => {
    assert.deepEqual(CURATED_DEFAULT_TOOL_IDS, []);
  });

  it("converts length, mass, temperature, and storage units locally", () => {
    assert.equal(evaluateUnitConversion("10km to mi")?.formatted, "6.2137 mi");
    assert.equal(evaluateUnitConversion("100F to C")?.formatted, "37.7778 °C");
    assert.equal(evaluateUnitConversion("2.5GB = MB")?.formatted, "2560 MB");
    assert.equal(evaluateUnitConversion("1kg 转 斤")?.formatted, "2 斤");
    assert.equal(evaluateUnitConversion("hello world"), null);
  });

  it("evaluates relative dates, timestamps, and timezones", () => {
    const fixed = Date.UTC(2026, 0, 10, 12, 0, 0);
    const rel = evaluateDateOrTimezone("10天后", fixed);
    assert.ok(rel?.copyText.includes("2026-01-20"));

    const ts = evaluateDateOrTimezone("now", fixed);
    assert.equal(ts?.copyText, String(Math.floor(fixed / 1000)));

    const tz = evaluateDateOrTimezone("东京时间", fixed);
    assert.ok(tz?.badge.includes("东京"));
  });

  it("handles base64 encode/decode and percent URL decode", () => {
    const enc = evaluateLocalEncoding("b64 hello keyline");
    assert.equal(enc?.copyText, "aGVsbG8ga2V5bGluZQ==");

    const dec = evaluateLocalEncoding("unb64 aGVsbG8ga2V5bGluZQ==");
    assert.equal(dec?.copyText, "hello keyline");

    const urlDec = evaluateLocalEncoding("https://example.com/?q=%E4%B8%AD%E6%96%87");
    assert.equal(urlDec?.copyText, "https://example.com/?q=中文");
  });

  it("never emits retired legacy extension IDs in clipboard previews", () => {
    const retired = new Set([
      "keyline.image-studio",
      "keyline.calculator",
      "keyline.translation",
      "keyline.snippets",
      "keyline.local-files",
      "keyline.diff",
      "keyline.json-viewer",
      "keyline.qr-code",
    ]);
    const samples = [
      { sequence: 1, kind: "image", imageWidth: 100, imageHeight: 100 },
      { sequence: 2, kind: "text", text: "12 * 34" },
      { sequence: 3, kind: "text", text: "Hello world this is a long enough English sentence for preview." },
      { sequence: 4, kind: "text", text: "这是一段比较长的中文文本，用来测试不再推荐旧版扩展和存入笔记。" },
      { sequence: 5, kind: "text", text: '{"ok":true,"count":3}' },
      { sequence: 6, kind: "text", text: "https://keyline.dev/docs" },
    ];
    for (const s of samples) {
      const hit = inspectClipboardPreview(s);
      if (hit?.openExtensionId) assert.equal(retired.has(hit.openExtensionId), false);
      if (hit?.secondaryExtensionId) assert.equal(retired.has(hit.secondaryExtensionId), false);
    }
  });
});
