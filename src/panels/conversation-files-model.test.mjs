import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  buildPathBreadcrumbs,
  canEditFileInWorkspaceEditor,
  clampExplorerTreeWidth,
  computeEnterAutoIndent,
  computeLineAndCol,
  detectEditorLanguage,
  filterSharedEntriesByOrigin,
  findTextMatches,
  indentLinesInText,
  isSameOrDescendantPath,
  isSamePath,
  joinLocalPath,
  resolveActiveSidebarSharedSelection,
  resolveDocumentOrigin,
  resolveFilterForDocCreate,
  resolveFilterForRevealedOrigin,
  shouldUseFilesSplitView,
  updateRecentFolders,
} from "./conversation-files-model.ts";

test("resolveDocumentOrigin classifies user-authored docs as user and partner/system docs as agent", () => {
  assert.equal(resolveDocumentOrigin({ authorType: "user" }), "user");
  assert.equal(resolveDocumentOrigin({ authorType: "agent" }), "agent");
  assert.equal(resolveDocumentOrigin({ authorType: undefined }), "agent");
});

test("filterSharedEntriesByOrigin separates partner deliverables from user-sent files", () => {
  const entries = [
    { id: "doc-1", origin: "agent" },
    { id: "img-1", origin: "user" },
    { id: "pdf-1", origin: "agent" },
    { id: "doc-2", origin: "user" },
  ];

  assert.deepEqual(
    filterSharedEntriesByOrigin(entries, "all").map((e) => e.id),
    ["doc-1", "img-1", "pdf-1", "doc-2"],
  );
  assert.deepEqual(
    filterSharedEntriesByOrigin(entries, "agent").map((e) => e.id),
    ["doc-1", "pdf-1"],
  );
  assert.deepEqual(
    filterSharedEntriesByOrigin(entries, "user").map((e) => e.id),
    ["img-1", "doc-2"],
  );
  assert.deepEqual(
    filterSharedEntriesByOrigin(entries, "local").map((e) => e.id),
    ["doc-1", "img-1", "pdf-1", "doc-2"],
  );
});

test("resolveFilterForRevealedOrigin and resolveFilterForDocCreate preserve compatible tabs and fall back to all", () => {
  assert.equal(resolveFilterForRevealedOrigin("all", "agent"), "all");
  assert.equal(resolveFilterForRevealedOrigin("agent", "agent"), "agent");
  assert.equal(resolveFilterForRevealedOrigin("user", "agent"), "all");
  assert.equal(resolveFilterForRevealedOrigin("local", "user"), "all");

  assert.equal(resolveFilterForDocCreate("user"), "user");
  assert.equal(resolveFilterForDocCreate("all"), "all");
  assert.equal(resolveFilterForDocCreate("agent"), "all");
  assert.equal(resolveFilterForDocCreate("local"), "all");
});

test("ConversationFilesExtension uses single-row origin filter bar (all / agent / user | local)", () => {
  const extSrc = fs.readFileSync(
    path.join(import.meta.dirname, "ConversationFilesExtension.tsx"),
    "utf8",
  );
  assert.match(extSrc, /selectFileFilter\("agent"\)/);
  assert.match(extSrc, /selectFileFilter\("user"\)/);
  assert.match(extSrc, /tr\("伙伴交付", "Delivered"\)/);
  assert.match(extSrc, /tr\("我发送", "Sent by Me"\)/);
  assert.doesNotMatch(extSrc, /selectFileFilter\("media"\)/);
  assert.doesNotMatch(extSrc, /selectFileFilter\("other"\)/);
});

test("resolveActiveSidebarSharedSelection extracts active doc or artifact id only when preview is open", () => {
  assert.deepEqual(resolveActiveSidebarSharedSelection(null, false), { docId: null, artifactId: null });
  assert.deepEqual(
    resolveActiveSidebarSharedSelection(
      { fileFilter: "all", inlineSharedOpen: true, selectedSharedKey: "doc:doc-1" },
      false,
    ),
    { docId: "doc-1", artifactId: null },
  );
  assert.deepEqual(
    resolveActiveSidebarSharedSelection(
      { fileFilter: "agent", inlineSharedOpen: true, selectedSharedKey: "art:art-9" },
      false,
    ),
    { docId: null, artifactId: "art-9" },
  );
  // Closed inline preview in compact mode must not report an active doc/artifact
  assert.deepEqual(
    resolveActiveSidebarSharedSelection(
      { fileFilter: "all", inlineSharedOpen: false, selectedSharedKey: "doc:doc-1" },
      false,
    ),
    { docId: null, artifactId: null },
  );
  // Fullscreen split view keeps selected entry active even when inlineSharedOpen is false
  assert.deepEqual(
    resolveActiveSidebarSharedSelection(
      { fileFilter: "all", inlineSharedOpen: false, selectedSharedKey: "doc:doc-1" },
      true,
    ),
    { docId: "doc-1", artifactId: null },
  );
  // Local directory tab never reports a shared doc/artifact
  assert.deepEqual(
    resolveActiveSidebarSharedSelection(
      { fileFilter: "local", inlineSharedOpen: true, selectedSharedKey: "doc:doc-1" },
      true,
    ),
    { docId: null, artifactId: null },
  );
});

test("ConversationFilesExtension persists per-tab file state through task and partner tabGroups", () => {
  const extSrc = fs.readFileSync(path.join(import.meta.dirname, "ConversationFilesExtension.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(import.meta.dirname, "MatterXrayView.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");

  assert.match(extSrc, /onBindTabFilesState\?:/);
  assert.match(extSrc, /initialFilesState=\{tab\?\.filesState \?\? null\}/);
  assert.match(xraySrc, /bindFilesStateToSidebarTab\(/);
  assert.match(xraySrc, /onBindTabFilesState:\s*handleBindTaskFilesTab/);
  assert.match(workspaceSrc, /bindFilesStateToSidebarTab\(/);
  assert.match(workspaceSrc, /onBindTabFilesState:\s*handleBindPartnerFilesTab/);
});

test("width-aware split view activates at >= 640px or fullscreen and clamps explorer width safely", () => {
  assert.equal(shouldUseFilesSplitView(false, 420), false);
  assert.equal(shouldUseFilesSplitView(false, 639), false);
  assert.equal(shouldUseFilesSplitView(false, 640), true);
  assert.equal(shouldUseFilesSplitView(false, 960), true);
  assert.equal(shouldUseFilesSplitView(true, 400), true);

  assert.equal(clampExplorerTreeWidth(268, 900), 268);
  assert.equal(clampExplorerTreeWidth(100, 900), 184);
  assert.equal(clampExplorerTreeWidth(600, 900), 440);
  // On 640px container, leaves at least 280px for editor/preview
  assert.equal(clampExplorerTreeWidth(420, 640), 360);
});

test("free directory navigation helpers build POSIX and Windows breadcrumbs and track recent folders", () => {
  const macCrumbs = buildPathBreadcrumbs(
    "/Users/demo/Documents/iHeyTang/mofli-deskpet",
    "/Users/demo",
  );
  assert.deepEqual(macCrumbs, [
    { name: "~", path: "/Users/demo", isHome: true },
    { name: "Documents", path: "/Users/demo/Documents" },
    { name: "iHeyTang", path: "/Users/demo/Documents/iHeyTang" },
    { name: "mofli-deskpet", path: "/Users/demo/Documents/iHeyTang/mofli-deskpet" },
  ]);

  const rootCrumbs = buildPathBreadcrumbs("/var/log", "/Users/demo");
  assert.deepEqual(rootCrumbs, [
    { name: "/", path: "/", isFsRoot: true },
    { name: "var", path: "/var" },
    { name: "log", path: "/var/log" },
  ]);

  assert.deepEqual(buildPathBreadcrumbs("/", "/Users/demo"), [{ name: "/", path: "/", isFsRoot: true }]);

  const winCrumbs = buildPathBreadcrumbs("C:\\Users\\Alice\\Code\\Keyline", "C:\\Users\\Alice");
  assert.deepEqual(winCrumbs, [
    { name: "~", path: "C:\\Users\\Alice", isHome: true },
    { name: "Code", path: "C:\\Users\\Alice\\Code" },
    { name: "Keyline", path: "C:\\Users\\Alice\\Code\\Keyline" },
  ]);

  assert.equal(isSameOrDescendantPath("/Users/demo/repo/src", "/Users/demo/repo"), true);
  assert.equal(isSameOrDescendantPath("/Users/demo/repo-other", "/Users/demo/repo"), false);
  assert.equal(isSameOrDescendantPath("/etc", "/"), true);
  assert.equal(isSamePath("/", "/"), true);
  assert.equal(isSamePath("C:\\Users\\Alice\\", "c:/users/alice"), true);
  assert.equal(joinLocalPath("/Users/demo/repo", "src/app.ts"), "/Users/demo/repo/src/app.ts");
  assert.equal(joinLocalPath("C:\\Repo", "src/app.ts"), "C:\\Repo\\src\\app.ts");

  const recent = updateRecentFolders(["/a", "/b", "/c"], "/b", 3);
  assert.deepEqual(recent, ["/b", "/a", "/c"]);
});

test("lightweight editor helpers detect languages, editability, line/col, search, and indentation", () => {
  assert.equal(detectEditorLanguage("App.tsx").id, "tsx");
  assert.equal(detectEditorLanguage("mofli-deskpet.code-workspace").isJson, true);
  assert.equal(detectEditorLanguage("README.md").isMarkdown, true);
  assert.equal(detectEditorLanguage("Dockerfile").label, "Dockerfile");
  assert.equal(detectEditorLanguage("chart.vl.json").isVisual, "vega-lite");

  assert.equal(canEditFileInWorkspaceEditor({ name: "index.ts", mimeType: "text/plain", size: 1024 }), true);
  assert.equal(canEditFileInWorkspaceEditor({ name: "logo.svg", mimeType: "image/svg+xml", size: 2048 }), true);
  assert.equal(canEditFileInWorkspaceEditor({ name: "huge.ts", mimeType: "text/plain", size: 3 * 1024 * 1024 }), false);
  assert.equal(canEditFileInWorkspaceEditor({ name: "photo.png", mimeType: "image/png", size: 512 }), false);

  assert.deepEqual(computeLineAndCol("abc\ndef\nghi", 0), { line: 1, col: 1 });
  assert.deepEqual(computeLineAndCol("abc\ndef\nghi", 6), { line: 2, col: 3 });

  const hits = findTextMatches("Alpha beta ALPHA", "alpha", false);
  assert.equal(hits.length, 2);
  assert.equal(findTextMatches("Alpha beta ALPHA", "alpha", true).length, 0);

  const indented = indentLinesInText("one\ntwo", 0, 7, false, 2);
  assert.equal(indented.text, "  one\n  two");
  const outdented = indentLinesInText(indented.text, 0, indented.text.length, true, 2);
  assert.equal(outdented.text, "one\ntwo");

  const autoEnter = computeEnterAutoIndent("  if (ok) {", 11, 11, 2);
  assert.equal(autoEnter.text, "  if (ok) {\n    ");
});

test("ConversationFilesExtension wires width-aware split explorer, free local navigation, and WorkspaceFileEditor", () => {
  const extSrc = fs.readFileSync(path.join(import.meta.dirname, "ConversationFilesExtension.tsx"), "utf8");
  const editorSrc = fs.readFileSync(path.join(import.meta.dirname, "WorkspaceFileEditor.tsx"), "utf8");

  assert.match(extSrc, /ResizeObserver/);
  assert.match(extSrc, /shouldUseFilesSplitView\(fullscreen,\s*containerWidth\)/);
  assert.match(extSrc, /method:\s*"workspace_fs_places"/);
  assert.match(extSrc, /invoke<string \| null>\("agent_pick_directory"/);
  assert.match(extSrc, /method:\s*"workspace_fs_create"/);
  assert.match(extSrc, /method:\s*"workspace_fs_rename"/);
  assert.match(extSrc, /invoke\("agent_workspace_trash"/);
  assert.match(extSrc, /<WorkspaceFileEditor\b/);

  assert.match(editorSrc, /method:\s*"workspace_file_write"/);
  assert.match(editorSrc, /renderHighlightedCode\(/);
  assert.match(editorSrc, /kfe-conflict-bar/);
  assert.match(editorSrc, /kfe-find-bar/);
});
