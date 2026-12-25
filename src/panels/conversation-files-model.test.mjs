import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  filterSharedEntriesByOrigin,
  resolveActiveSidebarSharedSelection,
  resolveDocumentOrigin,
  resolveFilterForDocCreate,
  resolveFilterForRevealedOrigin,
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
