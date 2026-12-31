import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  looksLikeJsonText,
  looksLikeUrlText,
  matchBuiltinContextToolTriggers,
  parseDiffFenceToSides,
  parseUnifiedDiffPatch,
} from "./tool-triggers.ts";
import { createInstalledToolsStore } from "./installed-tools-store.ts";

const ALL_BUILTINS = new Set([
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

test("parseUnifiedDiffPatch parses single-file, multi-file, and non-diff inputs cleanly", () => {
  const multi = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-export const oldVal = 1;",
    "+export const newVal = 2;",
    " export const keep = true;",
    "diff --git a/src/added.ts b/src/added.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/added.ts",
    "@@ -0,0 +1,2 @@",
    "+export const hello = 'world';",
    "+export const ok = true;",
  ].join("\n");

  const sections = parseUnifiedDiffPatch(multi);
  assert.ok(sections);
  assert.equal(sections.length, 2);
  assert.equal(sections[0]?.beforeLabel, "src/a.ts");
  assert.equal(sections[0]?.afterLabel, "src/a.ts");
  assert.equal(sections[0]?.before, "export const oldVal = 1;\nexport const keep = true;");
  assert.equal(sections[0]?.after, "export const newVal = 2;\nexport const keep = true;");
  assert.equal(sections[1]?.beforeLabel, "/dev/null");
  assert.equal(sections[1]?.afterLabel, "src/added.ts");
  assert.equal(sections[1]?.before, "");
  assert.equal(sections[1]?.after, "export const hello = 'world';\nexport const ok = true;");

  assert.equal(parseUnifiedDiffPatch("plain text without diff headers\nsecond line"), null);
  assert.equal(parseUnifiedDiffPatch("- shopping\n- milk\n+ bonus"), null);
});

test("parseUnifiedDiffPatch handles hunk-internal ---/+++, cross-hunk same-line edits, non-Git multi-file patches, and truncated hunks", () => {
  // 1. Removed '-- old' and added '++ new' inside a hunk must NOT be mistaken for file headers
  const innerMarkers = [
    "--- a/notes.md",
    "+++ b/notes.md",
    "@@ -1,3 +1,3 @@",
    " title",
    "--- old",
    "+++ new",
    " footer",
  ].join("\n");
  const innerSections = parseUnifiedDiffPatch(innerMarkers);
  assert.ok(innerSections);
  assert.equal(innerSections.length, 1);
  assert.equal(innerSections[0]?.beforeLabel, "notes.md");
  assert.equal(innerSections[0]?.afterLabel, "notes.md");
  assert.equal(innerSections[0]?.before, "title\n-- old\nfooter");
  assert.equal(innerSections[0]?.after, "title\n++ new\nfooter");

  // 2. Deleting a line in hunk 1 and adding the same line in hunk 2 stays separate (no cancel-out)
  const twoHunks = [
    "--- a/list.txt",
    "+++ b/list.txt",
    "@@ -1,2 +1,1 @@",
    "-shared",
    " top",
    "@@ -10,1 +9,2 @@",
    " bottom",
    "+shared",
  ].join("\n");
  const hunkSections = parseUnifiedDiffPatch(twoHunks);
  assert.ok(hunkSections);
  assert.equal(hunkSections.length, 2);
  assert.equal(hunkSections[0]?.before, "shared\ntop");
  assert.equal(hunkSections[0]?.after, "top");
  assert.equal(hunkSections[1]?.before, "bottom");
  assert.equal(hunkSections[1]?.after, "bottom\nshared");
  assert.match(hunkSections[0]?.beforeLabel ?? "", /@@ -1,2 \+1,1 @@/);
  assert.match(hunkSections[1]?.afterLabel ?? "", /@@ -10,1 \+9,2 @@/);

  // 3. Non-Git multi-file unified diff stays split per file
  const nonGitMulti = [
    "--- foo.txt\t2026-01-01",
    "+++ foo.txt\t2026-01-02",
    "@@ -1,1 +1,1 @@",
    "-old foo",
    "+new foo",
    "--- bar.txt\t2026-01-01",
    "+++ bar.txt\t2026-01-02",
    "@@ -1,1 +1,1 @@",
    "-old bar",
    "+new bar",
  ].join("\n");
  const nonGitSections = parseUnifiedDiffPatch(nonGitMulti);
  assert.ok(nonGitSections);
  assert.equal(nonGitSections.length, 2);
  assert.equal(nonGitSections[0]?.beforeLabel, "foo.txt");
  assert.equal(nonGitSections[1]?.beforeLabel, "bar.txt");

  // 4. Truncated hunk falls back to null (Raw view)
  const truncated = [
    "--- a/big.ts",
    "+++ b/big.ts",
    "@@ -1,5 +1,5 @@",
    " line 1",
    "-line 2",
  ].join("\n");
  assert.equal(parseUnifiedDiffPatch(truncated), null);
});

test("createInstalledToolsStore ignores stale out-of-order responses and notifies immediately on invalidate", async () => {
  let resolveFirst;
  let resolveSecond;
  let callCount = 0;
  const store = createInstalledToolsStore({
    canFetch: () => true,
    fetchTools: () => {
      callCount += 1;
      return new Promise((resolve) => {
        if (callCount === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      });
    },
  });

  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });

  const firstLoad = store.ensureLoaded();
  assert.equal(callCount, 1);

  // Invalidate while first request is still in-flight -> notifies immediately and starts fresh fetch
  store.invalidate();
  assert.equal(notifications, 1);
  assert.equal(store.getSnapshot().length, 0);
  assert.equal(callCount, 2);

  // Resolve the newer second request first (empty list after uninstall)
  resolveSecond([]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(store.getSnapshot().length, 0);

  // Late first response with uninstalled tool MUST be ignored
  resolveFirst([{ id: "tool:text-diff", slug: "text-diff", title: "文本对比", enabled: true }]);
  await firstLoad;
  assert.equal(store.getSnapshot().length, 0);

  unsubscribe();
});

test("artifact tool handoff strictly gates on installed tools and never falls back to uninstalled legacy IDs", () => {
  const launcherSrc = readFileSync(path.join(process.cwd(), "src/shared/tool-launcher.ts"), "utf8");
  assert.doesNotMatch(launcherSrc, /matched\?\.id\s*\?\?\s*["']tool:text-diff["']/);
  assert.doesNotMatch(launcherSrc, /matched\?\.id\s*\?\?\s*["']tool:json-viewer["']/);
  assert.match(launcherSrc, /if\s*\(!installedTools\s*\|\|\s*installedTools\.length\s*===\s*0\)\s*return null;/);

  const previewSrc = readFileSync(path.join(process.cwd(), "src/panels/AgentArtifactPreview.tsx"), "utf8");
  assert.match(previewSrc, /useInstalledTools\(\)/);
  assert.match(previewSrc, /findArtifactToolHandoff\(artifact,\s*installedTools\)/);
  assert.match(previewSrc, /<A2UIDiffView\b/);
});
