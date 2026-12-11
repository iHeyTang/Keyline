import assert from "node:assert/strict";
import test from "node:test";
import {
  looksLikeJsonText,
  looksLikeUrlText,
  matchBuiltinContextToolTriggers,
  parseDiffFenceToSides,
} from "./tool-triggers.ts";

const ALL_BUILTINS = new Set([
  "keyline.clipboard-history",
  "keyline.json-viewer",
  "keyline.qr-code",
  "keyline.diff",
]);

test("matchBuiltinContextToolTriggers surfaces JSON, URL, screenshot QR, and Diff cleanly without clutter", () => {
  const jsonTriggers = matchBuiltinContextToolTriggers({
    selectedText: '{"ok":true,"items":[1,2,3]}',
    enabledBuiltinIds: ALL_BUILTINS,
  });
  assert.equal(jsonTriggers[0]?.toolId, "keyline.json-viewer");
  assert.equal(jsonTriggers.length, 1);

  const urlTriggers = matchBuiltinContextToolTriggers({
    selectedText: "https://keyline.dev/docs/a2ui",
    enabledBuiltinIds: ALL_BUILTINS,
  });
  assert.equal(urlTriggers.length, 1);
  assert.equal(urlTriggers[0]?.toolId, "keyline.qr-code");
  assert.equal(urlTriggers[0]?.kind, "qr_generate");

  const imgTriggers = matchBuiltinContextToolTriggers({
    hasImage: true,
    enabledBuiltinIds: ALL_BUILTINS,
  });
  assert.equal(imgTriggers.length, 1);
  assert.equal(imgTriggers[0]?.toolId, "keyline.qr-code");
  assert.equal(imgTriggers[0]?.kind, "qr_decode");

  const multilineTriggers = matchBuiltinContextToolTriggers({
    selectedText: "line 1\nline 2\nline 3",
    enabledBuiltinIds: ALL_BUILTINS,
  });
  assert.equal(multilineTriggers.some((t) => t.toolId === "keyline.diff"), true);

  // Disabled built-in tools never surface
  const disabledTriggers = matchBuiltinContextToolTriggers({
    selectedText: '{"a":1}',
    hasImage: true,
    enabledBuiltinIds: new Set(),
  });
  assert.equal(disabledTriggers.length, 0);
});

test("looksLikeJsonText and looksLikeUrlText recognize valid, JSONC, and URL snippets", () => {
  assert.equal(looksLikeJsonText('{"a": 1, "b": 2,}'), true);
  assert.equal(looksLikeJsonText("hello world"), false);
  assert.equal(looksLikeUrlText("https://example.com/a?b=1"), true);
  assert.equal(looksLikeUrlText("not a url"), false);
});

test("parseDiffFenceToSides splits unified diff hunks into before and after texts", () => {
  const diff = [
    "--- a/app.ts",
    "+++ b/app.ts",
    "@@ -1,3 +1,3 @@",
    " const title = 'Keyline';",
    "-const mode = 'legacy';",
    "+const mode = 'a2ui';",
    " export { title, mode };",
  ].join("\n");
  const { before, after } = parseDiffFenceToSides(diff);
  assert.equal(before, "const title = 'Keyline';\nconst mode = 'legacy';\nexport { title, mode };");
  assert.equal(after, "const title = 'Keyline';\nconst mode = 'a2ui';\nexport { title, mode };");
});
